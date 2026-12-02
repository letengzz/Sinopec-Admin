/**
 * 钉钉考勤报表导入。
 *
 * 钉钉导出的工作簿有两个 sheet：
 *   - `原始记录`：一次打卡一行，是**明细**，每行自带完整日期；
 *   - `打卡时间`：按「人 × 日」把当天所有时刻挤在一个单元格里，日期只写在表头的
 *     「1,2,3,六,日,中秋节」标签里。
 *
 * 优先用 `原始记录`：日期不用猜，一行一个时刻，最不容易出错。
 *
 * 但有的报表**只有 `打卡时间`**（管理员按「只看打卡时间」的口径导出，或者报表被
 * 二次整理过）。这种文件不能直接拒收 —— 内容其实一模一样，只是粒度不同，所以
 * 退回按格子解析：拿报表横幅里的「统计日期：A 至 B」当日期基准，把每个格子里的
 * 时刻切分开，一天攒成一个 `punches` 串再落库。
 *
 * 落库口径：**只存事实**（某人某天几点打的卡），不存「正常/迟到/半天」——
 * 判定规则是设置里可改的，状态必须由前端按当前设置实时算，否则改一次设置
 * 就得重算全表。
 */
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import * as XLSX from 'xlsx';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import { assertSpreadsheetReadable, clampCellText } from '../spreadsheet-guard';
import { nowSeconds } from './token';
import { SECRET_FIELDS } from './user-service';
import { decryptSecretSafe } from '../security/secret-crypto';

/** 文件大小上限：一份全公司的月度报表也就几百 KB，5MB 足够。 */
export const MAX_ATTENDANCE_IMPORT_BYTES = 5 * 1024 * 1024;
/** 行数上限：1782 行对应 16 人一个月，5 万行足够一个中型公司。 */
const MAX_ROWS = 50000;
/** 列数上限：明细表 20 列；「打卡时间」表是 6 个信息列 + 每天一列（整月 37 列）。 */
const MAX_COLUMNS = 128;
/** 单天打卡时刻上限：一天刷十几次脸的极端情况也要能装下。 */
const MAX_PUNCHES_PER_DAY = 20;

export interface AttendanceImportResult {
  fileName: string;
  /** 读到的打卡条数：明细表按行数，格子表按切分出的时刻数 */
  totalRows: number;
  /** 匹配到账号的人数 */
  matchedPeople: number;
  /** 写入的「人 × 天」条数 */
  importedDays: number;
  /** 没匹配到账号的人（姓名 + 身份证号 + 行数），交给页面提示 */
  unmatched: Array<{ name: string; idCard: string; rows: number }>;
  /** 文件里出现但填不了身份证号的行数（缺列或值不合法） */
  invalidRows: number;
  /** 本次覆盖到的月份（YYYY-MM，升序），页面据此跳到对应月份 */
  months: string[];
  /** 报表表头的统计区间（「统计日期：A 至 B」），旧版报表没写时为 null */
  range: AttendanceReportRange | null;
  /** 数据来自哪张表：`原始记录` 明细，还是只有 `打卡时间` 时的格子表 */
  source: AttendanceReportSource;
  /** 与库里旧值的差异：用来回答「我明明改了文件，为什么日历没变」 */
  diff: AttendanceImportDiff;
}

/**
 * 本次写入与旧值的差异。
 *
 * 为什么要算它：改完报表重导却没看到变化时，人第一反应是「导入没成功」。
 * 有了这几项就能当场分清是「文件里根本没用新值」还是「真的写进去了」。
 */
export interface AttendanceImportDiff {
  /** 库里没有、本次新增的天数 */
  added: number;
  /** 库里有、但打卡时刻变了的天数 */
  changed: number;
  /** 库里有、且时刻完全相同的天数（说明文件内容没变） */
  unchanged: number;
  /** 库里有、本次文件里没有而被清掉的天数 */
  removed: number;
  /** 变化样本（最多 5 条），让页面直接显示「09-04 07:10 → 07:20」 */
  samples: Array<{ userId: number; workDate: string; before: string; after: string }>;
}

/** 报表统计区间：横幅里写着「统计日期：2026-09-01 至 2026-09-30」。 */
export interface AttendanceReportRange {
  from: string;
  to: string;
}

/**
 * 打卡数据的来源表。
 *
 *   detail：`原始记录`，一行一个时刻，日期在行里；
 *   grid  ：`打卡时间`，一人一行一天一列，时刻挤在格子里（导入时切分）。
 */
export type AttendanceReportSource = 'detail' | 'grid';

interface ParsedPerson {
  name: string;
  idCard: string;
  /** work_date → 当天的打卡时刻集合 */
  days: Map<string, Set<string>>;
  rows: number;
}

/** 姓名列可能带「（离职）」后缀，去掉后才是账号里的昵称。 */
function cleanName(raw: string): string {
  return raw.replace(/[（(]\s*离职\s*[)）]\s*$/u, '').trim();
}

/** 身份证号：去掉空格和不可见字符，末位 x 统一大写。 */
function cleanIdCard(raw: string): string {
  return raw.replace(/\s+/g, '').toUpperCase();
}

/** `2026-09-04 17:01` / `2026-09-04 17:01:23` → 日期 + HH:mm。 */
function splitPunchTime(raw: string): { date: string; time: string } | null {
  const match = raw.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/);
  if (!match) return null;
  const [, date = '', hour = '0', minute = '00'] = match;
  return { date, time: `${hour.padStart(2, '0')}:${minute}` };
}

/** 表头行定位：钉钉报表前两行是横幅，真正表头里同时有「姓名」和「打卡时间」。 */
function findHeaderRow(rows: unknown[][]): number {
  return rows.findIndex((row) => {
    const cells = row.map((cell) => String(cell ?? '').trim());
    return cells.includes('姓名') && cells.includes('打卡时间');
  });
}

/** 表头横幅里的统计区间，取前 6 行找，找不到就返回 null（老版本报表没写）。 */
function findReportRange(rows: unknown[][]): AttendanceReportRange | null {
  for (let index = 0; index < Math.min(rows.length, 6); index += 1) {
    const text = (rows[index] ?? []).map((cell) => String(cell ?? '')).join(' ');
    const match = text.match(/(\d{4}-\d{2}-\d{2})\s*(?:至|~|～)\s*(\d{4}-\d{2}-\d{2})/u);
    if (!match) continue;
    const [, from = '', to = ''] = match;
    return from <= to ? { from, to } : { from: to, to: from };
  }
  return null;
}

/**
 * 报表区间覆盖的月份（YYYY-MM，升序）。
 *
 * 为什么不用「有打卡的日期」推月份：某人整月一次卡都没打时，他根本不会出现在
 * 明细里，按打卡日期推月份就会漏掉整月无人打卡的月份 —— 那个月的旧数据留在库里，
 * 日历上还是上一次导入的内容。
 */
export function monthSpanOf(range: AttendanceReportRange): string[] {
  const endKey = range.to.slice(0, 7);
  let [year, month] = range.from.slice(0, 7).split('-').map(Number) as [number, number];
  const months: string[] = [];
  for (let guard = 0; guard < 36; guard += 1) {
    const key = `${year}-${String(month).padStart(2, '0')}`;
    months.push(key);
    if (key >= endKey) break;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** `2026-09-05` 加 n 天（跨月、跨年都对）。 */
function addDays(date: string, days: number): string {
  const [year = 1970, month = 1, day = 1] = date.split('-').map(Number);
  const value = new Date(Date.UTC(year, month - 1, day + days));
  return `${value.getUTCFullYear()}-${pad2(value.getUTCMonth() + 1)}-${pad2(value.getUTCDate())}`;
}

/** 报表区间覆盖的天数（含首末两日）。 */
function spanDays(range: AttendanceReportRange): number {
  const [year = 1970, month = 1, day = 1] = range.from.split('-').map(Number);
  const [endYear = 1970, endMonth = 1, endDay = 1] = range.to.split('-').map(Number);
  const start = Date.UTC(year, month - 1, day);
  const end = Date.UTC(endYear, endMonth - 1, endDay);
  return Math.round((end - start) / 86400000) + 1;
}

/**
 * 一格里的所有打卡时刻。
 *
 * `打卡时间` 表的一个格子长这样：`06:30  \n11:31  \n13:20  \n18:01  `，也可能
 * 掺着「补卡」「外勤」「缺卡」这类文字。只认 `HH:mm`（带秒的 `HH:mm:ss` 也认，
 * 秒丢掉，和 `原始记录` 的粒度保持一致）。
 */
export function splitPunchCell(raw: string): string[] {
  const times: string[] = [];
  for (const match of raw.matchAll(/(\d{1,2}):(\d{2})(?::\d{2})?/g)) {
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) continue;
    if (hour > 23 || minute > 59) continue;
    times.push(`${pad2(hour)}:${pad2(minute)}`);
  }
  return times;
}

/**
 * `打卡时间` 表的日期表头 → 每一列对应的日期。
 *
 * 表头长这样：`1,2,3,4,六,日,7,8,9,10,11,六,日,14,…,中秋节,…,30`。
 * 数字是几号，`六/日/节假日` 只是那一天的标签，所以日期只能靠**列序**推：
 *
 *   1. 列数正好等于区间天数（钉钉导整月/整段时都是这样）→ 直接按区间首日顺延；
 *   2. 列数多了（表头前有空白列、或末尾多出空列）→ 拿「几号」标签当锚点，
 *      再用其余数字标签验一遍，对得上才用。
 *
 * 两步都推不出来就报错，而不是猜 —— 日期错一位，整月考勤就全错行了。
 */
export function resolveGridDates(
  labels: readonly string[],
  range: AttendanceReportRange,
): Array<string | null> {
  const clean = labels.map((label) => String(label ?? '').trim());
  const fromDay = Number(range.from.slice(8, 10));
  const days = spanDays(range);

  // 按锚点列展开成日期，区间外的列（表头前后的空白）留 null。
  const expand = (anchorIndex: number, anchorDate: string): Array<string | null> =>
    clean.map((_, index) => {
      const date = addDays(anchorDate, index - anchorIndex);
      return date >= range.from && date <= range.to ? date : null;
    });

  // 数字标签与推出来的日期对不对得上：只要漏一个，就说明锚点选错了。
  const matches = (dates: Array<string | null>): boolean => {
    let checked = 0;
    for (const [index, label] of clean.entries()) {
      if (!/^\d{1,2}$/.test(label)) continue;
      checked += 1;
      const date = dates[index];
      if (!date || Number(label) !== Number(date.slice(8, 10))) return false;
    }
    return checked > 0;
  };

  if (clean.length === days) {
    const dates = expand(0, range.from);
    if (matches(dates)) return dates;
  }

  // ① 「首日」标签（多数情况是 1 号）当锚点；② 再退到「1 号」标签 = 月初。
  for (const anchorDay of [fromDay, 1]) {
    const anchorIndex = clean.findIndex(
      (label) => /^\d{1,2}$/.test(label) && Number(label) === anchorDay,
    );
    if (anchorIndex < 0) continue;
    const anchorDate = `${range.from.slice(0, 7)}-${pad2(anchorDay)}`;
    const dates = expand(anchorIndex, anchorDate);
    if (matches(dates)) return dates;
  }

  throw new ApiError(
    '「打卡时间」表里的日期和报表统计区间对不上，无法确定每列是哪一天；请重新导出钉钉考勤报表（带「原始记录」表的那种）',
  );
}

/**
 * 花名册：`打卡时间` sheet 一人一行、带姓名和工号，**整月零打卡的人也在里面**。
 * 只取名单；打卡内容走 `parsePunchGrid`（同一张表，格子里的时刻要切分）。
 */
function parseRoster(workbook: XLSX.WorkBook): {
  entries: Array<{ name: string; idCard: string }>;
  rows: unknown[][];
} {
  const sheetName = workbook.SheetNames.find((name) => name.includes('打卡时间'));
  const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  if (!sheet) return { entries: [], rows: [] };

  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: false,
    blankrows: false,
    defval: '',
  });
  const headerIndex = findHeaderRow(rows);
  if (headerIndex < 0) return { entries: [], rows };

  const columns = new Map<string, number>();
  rows[headerIndex]!.forEach((cell, index) => {
    const title = String(cell ?? '').trim();
    if (title && !columns.has(title)) columns.set(title, index);
  });
  const nameIndex = columns.get('姓名');
  const idIndex = columns.get('工号') ?? columns.get('身份证号') ?? columns.get('证件号码');
  if (nameIndex === undefined || idIndex === undefined) return { entries: [], rows };

  const entries: Array<{ name: string; idCard: string }> = [];
  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    const name = cleanName(clampCellText(String(row[nameIndex] ?? '')));
    const idCard = cleanIdCard(clampCellText(String(row[idIndex] ?? '')));
    if (!name || !/^\d{17}[\dX]$/.test(idCard)) continue;
    entries.push({ name, idCard });
  }
  return { entries, rows };
}

/**
 * 解析工作簿：只返回「姓名 + 身份证号 + 日期 + 打卡时刻」，不碰数据库。
 * 抽成纯函数是为了能单测，也为了把「解析失败」和「匹配不上」两类错误分开。
 *
 * 两种报表都收：有 `原始记录` 走明细行，只有 `打卡时间` 就走格子表。
 */
export function parseDingTalkAttendance(buffer: Buffer): {
  sheetName: string;
  totalRows: number;
  people: ParsedPerson[];
  invalidRows: number;
  range: AttendanceReportRange | null;
  source: AttendanceReportSource;
} {
  assertSpreadsheetReadable(buffer);

  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const detailSheetName = workbook.SheetNames.find((name) => name.includes('原始记录'));
  const gridSheetName = workbook.SheetNames.find((name) => name.includes('打卡时间'));
  const sheetName = detailSheetName ?? gridSheetName ?? (workbook.SheetNames[0] ?? '');
  const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  if (!sheet) throw new ApiError('没有找到可读的工作表，请确认是钉钉导出的考勤报表');

  const range = XLSX.utils.decode_range(sheet['!ref'] ?? 'A1:A1');
  if (range.e.r - range.s.r + 1 > MAX_ROWS) {
    throw new ApiError(`行数超过 ${MAX_ROWS}，请按月拆分后再导入`);
  }
  if (range.e.c - range.s.c + 1 > MAX_COLUMNS) {
    throw new ApiError('列数异常，请使用钉钉导出的原始报表');
  }

  // raw: false 让日期/数字按单元格显示值取，避免 08:30 被读成序列号。
  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: false,
    blankrows: false,
    defval: '',
  });

  const headerIndex = findHeaderRow(rows);
  if (headerIndex < 0) {
    throw new ApiError('未找到「姓名」「打卡时间」列，请确认是钉钉导出的考勤报表');
  }

  const columns = new Map<string, number>();
  rows[headerIndex]!.forEach((cell, index) => {
    const title = String(cell ?? '').trim();
    if (title && !columns.has(title)) columns.set(title, index);
  });

  const roster = parseRoster(workbook);
  // 统计区间：主表横幅优先，没有再看花名册横幅。
  const reportRange = findReportRange(rows) ?? findReportRange(roster.rows);

  // 没有明细表才走格子表：格子表要按表头标签推日期，能走明细就不猜。
  const grid = !detailSheetName && Boolean(gridSheetName);
  const parsed = grid
    ? parsePunchGrid(rows, headerIndex, columns, reportRange)
    : parsePunchDetail(rows, headerIndex, columns);

  // 花名册补人：整月一次卡都没打的人只出现在「打卡时间」里，明细里查不到。
  // 不把他们补进来，这批人上个月的旧记录就永远不会被覆盖。
  //
  // 必须先补人再判断「有没有解析到记录」：明细里一条打卡都没有、但花名册有名单
  // 的报表（比如整月全员休假）也应该能导入 —— 它的作用就是把这批人的旧记录清掉。
  for (const entry of roster.entries) {
    const key = `${entry.name}|${entry.idCard}`;
    if (!parsed.people.has(key)) {
      parsed.people.set(key, { name: entry.name, idCard: entry.idCard, days: new Map(), rows: 0 });
    }
  }

  if (parsed.people.size === 0) {
    throw new ApiError('没有解析到有效的打卡记录，请检查报表内容');
  }

  return {
    sheetName,
    totalRows: parsed.totalRows,
    people: [...parsed.people.values()],
    invalidRows: parsed.invalidRows,
    range: reportRange,
    source: grid ? 'grid' : 'detail',
  };
}

interface ParsedPunches {
  people: Map<string, ParsedPerson>;
  /** 读到的打卡次数：明细表是行数，格子表是切出来的时刻数 */
  totalRows: number;
  invalidRows: number;
}

/** 把一批时刻并进某人名下（同一人可能出现在多行里）。 */
function mergePerson(
  people: Map<string, ParsedPerson>,
  name: string,
  idCard: string,
  days: Map<string, Set<string>>,
  punches: number,
): void {
  const key = `${name}|${idCard}`;
  const existing = people.get(key);
  if (!existing) {
    people.set(key, { name, idCard, days, rows: punches });
    return;
  }
  existing.rows += punches;
  for (const [date, times] of days) {
    const bucket = existing.days.get(date) ?? new Set<string>();
    for (const time of times) bucket.add(time);
    existing.days.set(date, bucket);
  }
}

/** 明细表 `原始记录`：一次打卡一行，行里自带完整日期。 */
function parsePunchDetail(
  rows: unknown[][],
  headerIndex: number,
  columns: Map<string, number>,
): ParsedPunches {
  const nameIndex = columns.get('姓名')!;
  // 钉钉把身份证号放在「工号」列；部分版本导出成「身份证号」「证件号码」。
  const idIndex = columns.get('工号') ?? columns.get('身份证号') ?? columns.get('证件号码');
  const timeIndex = columns.get('打卡时间')!;
  if (idIndex === undefined) {
    throw new ApiError('未找到身份证号列（钉钉报表里通常是「工号」列）');
  }

  const people = new Map<string, ParsedPerson>();
  let totalRows = 0;
  let invalidRows = 0;

  for (let index = headerIndex + 1; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    const name = cleanName(clampCellText(String(row[nameIndex] ?? '')));
    const idCard = cleanIdCard(clampCellText(String(row[idIndex] ?? '')));
    const punch = splitPunchTime(String(row[timeIndex] ?? ''));
    if (!name && !idCard && !punch) continue;
    totalRows += 1;

    // 姓名和身份证号缺一不可：只靠姓名会把重名的人合并成一个。
    if (!name || !/^\d{17}[\dX]$/.test(idCard) || !punch) {
      invalidRows += 1;
      continue;
    }

    const key = `${name}|${idCard}`;
    const person = people.get(key) ?? { name, idCard, days: new Map(), rows: 0 };
    person.rows += 1;
    const times = person.days.get(punch.date) ?? new Set<string>();
    times.add(punch.time);
    person.days.set(punch.date, times);
    people.set(key, person);
  }

  return { people, totalRows, invalidRows };
}

/** 日期表头里「这一天」的第一列：数字几号，或 `一…六 / 日` 的星期标签。 */
function findFirstDayColumn(labelRow: readonly unknown[]): number {
  const index = labelRow.findIndex((cell) =>
    /^(?:\d{1,2}|[一二三四五六日])$/u.test(String(cell ?? '').trim()),
  );
  return index < 0 ? 0 : index;
}

/**
 * 格子表 `打卡时间`：一人一行，一列一天，格子里挤着当天所有时刻。
 *
 * 格子的内容按 `splitPunchCell` 切分后与明细表口径完全一致（去重 + 升序）：
 * 一行一个时刻的行集合换成了一天一个时刻集合，落库后页面拿到的 `punches` 一模一样。
 */
function parsePunchGrid(
  rows: unknown[][],
  headerIndex: number,
  columns: Map<string, number>,
  range: AttendanceReportRange | null,
): ParsedPunches {
  const nameIndex = columns.get('姓名');
  const idIndex = columns.get('工号') ?? columns.get('身份证号') ?? columns.get('证件号码');
  if (nameIndex === undefined) {
    throw new ApiError('未找到「姓名」列，请确认是钉钉导出的考勤报表');
  }
  if (idIndex === undefined) {
    throw new ApiError('未找到身份证号列（钉钉报表里通常是「工号」列）');
  }
  if (!range) {
    throw new ApiError(
      '这份报表没有「统计日期」区间，无法确定「打卡时间」表里每列的日期；请导出带「原始记录」表的钉钉报表',
    );
  }

  // 日期标签在列名行的下一行：每列一个「1、2、六、日、中秋节」。
  const labelRow = rows[headerIndex + 1] ?? [];
  const firstDayColumn = columns.get('打卡时间') ?? findFirstDayColumn(labelRow);
  const dates = resolveGridDates(
    labelRow.slice(firstDayColumn).map((cell) => String(cell ?? '')),
    range,
  );

  const people = new Map<string, ParsedPerson>();
  let totalRows = 0;
  let invalidRows = 0;

  for (let index = headerIndex + 2; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    const name = cleanName(clampCellText(String(row[nameIndex] ?? '')));
    const idCard = cleanIdCard(clampCellText(String(row[idIndex] ?? '')));
    if (!name && !idCard) continue;

    const days = new Map<string, Set<string>>();
    let punches = 0;
    for (const [offset, date] of dates.entries()) {
      if (!date) continue;
      const times = splitPunchCell(String(row[firstDayColumn + offset] ?? ''));
      if (times.length === 0) continue;
      punches += times.length;
      const bucket = days.get(date) ?? new Set<string>();
      for (const time of times) bucket.add(time);
      days.set(date, bucket);
    }

    const valid = Boolean(name) && /^\d{17}[\dX]$/.test(idCard);
    // 没有打卡又没有可用身份：空行，跳过。整月零打卡但有身份的留下 —— 他要参与整月清旧。
    if (punches === 0 && !valid) continue;

    totalRows += punches;
    if (!valid) {
      invalidRows += 1;
      continue;
    }
    mergePerson(people, name, idCard, days, punches);
  }

  return { people, totalRows, invalidRows };
}

/** 分块写库：一条 INSERT 塞太多值会顶到 max_allowed_packet。 */
async function upsertDays(
  connection: PoolConnection,
  rows: Array<[number, string, string, string, number]>,
): Promise<number> {
  let affected = 0;
  for (let start = 0; start < rows.length; start += 500) {
    const chunk = rows.slice(start, start + 500);
    const [result] = await connection.query<ResultSetHeader>(
      'INSERT INTO `attendance_day` (`user_id`,`work_date`,`punches`,`source`,`update_time`) VALUES ? ON DUPLICATE KEY UPDATE `punches`=VALUES(`punches`),`source`=VALUES(`source`),`update_time`=VALUES(`update_time`)',
      [chunk],
    );
    // ON DUPLICATE KEY 的 affectedRows 对有变化的行记 2，这里只关心写没写成功。
    affected += result.affectedRows > 0 ? chunk.length : 0;
  }
  return affected;
}

/** 变化样本最多留 5 条，够看清「改了哪几天」，又不会把弹窗撑爆。 */
const DIFF_SAMPLE_LIMIT = 5;

/**
 * 纯函数：旧值 + 本次要写的值 → 差异统计。
 *
 * 这是给「我改了文件，重导却没变化」准备的诊断：如果 `changed` 是 0、
 * `unchanged` 等于写入天数，就说明上传的文件里本来就没有新值。
 */
export function buildImportDiff(
  existing: Map<string, { punches: string; userId: number; workDate: string }>,
  values: Array<[number, string, string, string, number]>,
): AttendanceImportDiff {
  const written = new Set<string>();
  const changedSamples: AttendanceImportDiff['samples'] = [];
  let added = 0;
  let changed = 0;
  let unchanged = 0;

  for (const [userId, workDate, punches] of values) {
    const key = `${userId}|${workDate}`;
    written.add(key);
    const old = existing.get(key);
    if (!old) {
      added += 1;
      continue;
    }
    if (old.punches === punches) {
      unchanged += 1;
      continue;
    }
    changed += 1;
    changedSamples.push({ userId, workDate, before: old.punches, after: punches });
  }

  let removed = 0;
  for (const key of existing.keys()) {
    if (!written.has(key)) removed += 1;
  }

  changedSamples.sort((left, right) => left.workDate.localeCompare(right.workDate));
  return {
    added,
    changed,
    unchanged,
    removed,
    samples: changedSamples.slice(0, DIFF_SAMPLE_LIMIT),
  };
}

/**
 * 导入入口：解析 → 按「姓名 + 身份证号」匹配账号 → 覆盖写这批人在报表月份的记录。
 *
 * 覆盖是**整月替换**：先把这批人在报表所跨月份里的旧记录删掉，再写入新记录。
 * 这样重导一份修正后的报表，日历显示的一定是这份报表的内容，不会混着上一次的数据。
 *
 * 匹配不上的人**不建号**：账号是管理员维护的，导入顺手造号会让权限体系失控。
 * 页面上会把这些人和身份证号列出来，补完账号再导一次即可。
 */
export async function importDingTalkAttendance(
  buffer: Buffer,
  fileName: string,
): Promise<AttendanceImportResult> {
  const parsed = parseDingTalkAttendance(buffer);
  const pool = getPool();

  const [userRows] = await pool.query<Array<{ id: number; nickname: string; id_card: string } & RowDataPacket>>(
    'SELECT `id`,`nickname`,`id_card` FROM `user` WHERE `id_card` <> \'\'',
  );
  const userIdByKey = new Map<string, number>();
  for (const row of userRows) {
    // id_card 在库里是密文：先解密再拼匹配键，否则考勤导入会一个人都对不上。
    const idCard = decryptSecretSafe(row.id_card, SECRET_FIELDS.idCard);
    if (!idCard) continue;
    userIdByKey.set(`${String(row.nickname).trim()}|${cleanIdCard(idCard)}`, Number(row.id));
  }

  const matched: Array<{ userId: number; name: string; days: Map<string, Set<string>> }> = [];
  const unmatched: AttendanceImportResult['unmatched'] = [];
  for (const person of parsed.people) {
    const userId = userIdByKey.get(`${person.name}|${person.idCard}`);
    if (userId) matched.push({ userId, name: person.name, days: person.days });
    else unmatched.push({ name: person.name, idCard: person.idCard, rows: person.rows });
  }

  if (matched.length === 0) {
    return {
      fileName,
      totalRows: parsed.totalRows,
      matchedPeople: 0,
      importedDays: 0,
      unmatched,
      invalidRows: parsed.invalidRows,
      months: [],
      range: parsed.range,
      source: parsed.source,
      diff: { added: 0, changed: 0, unchanged: 0, removed: 0, samples: [] },
    };
  }

  const values: Array<[number, string, string, string, number]> = [];
  const dates: string[] = [];
  const ts = nowSeconds();
  for (const person of matched) {
    for (const [date, times] of person.days) {
      const sorted = [...times].sort();
      const kept = sorted.slice(0, MAX_PUNCHES_PER_DAY);
      values.push([person.userId, date, kept.join(','), 'dingtalk', ts]);
      dates.push(date);
    }
  }

  // 覆盖口径：报表统计区间所跨的**整月**，而不是首末打卡日。
  // 报表里某人某天没有打卡（请假、外勤、记录被删、整月一次卡都没打）时，
  // 那天/那个月的旧记录必须一起消失，否则日历显示的是上一次导入的过期数据。
  // 只清这些人这些月份，不影响别的项目、别的月份。
  const months = [
    ...new Set([
      ...(parsed.range ? monthSpanOf(parsed.range) : []),
      ...dates.map((date) => date.slice(0, 7)),
    ]),
  ].sort();
  const monthClause = months.map(() => '`work_date` LIKE ?').join(' OR ');
  const userIds = matched.map((person) => person.userId);

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 先读旧值：既算差异（回答「我改了文件为什么没变化」），也给删除后的写入留底。
    const existing = new Map<string, { punches: string; userId: number; workDate: string }>();
    if (months.length > 0) {
      const [oldRows] = await connection.query<
        Array<{ user_id: number; work_date: string; punches: string } & RowDataPacket>
      >(
        `SELECT \`user_id\`,\`work_date\`,\`punches\` FROM \`attendance_day\` WHERE \`user_id\` IN (?) AND (${monthClause})`,
        [userIds, ...months.map((month) => `${month}-%`)],
      );
      for (const row of oldRows) {
        existing.set(`${row.user_id}|${row.work_date}`, {
          punches: String(row.punches ?? ''),
          userId: Number(row.user_id),
          workDate: String(row.work_date),
        });
      }
    }
    const diff = buildImportDiff(existing, values);

    if (months.length > 0) {
      await connection.query(
        `DELETE FROM \`attendance_day\` WHERE \`user_id\` IN (?) AND (${monthClause})`,
        [userIds, ...months.map((month) => `${month}-%`)],
      );
    }
    const affected = await upsertDays(connection, values);
    await connection.commit();
    return {
      fileName,
      totalRows: parsed.totalRows,
      matchedPeople: matched.length,
      importedDays: affected,
      unmatched,
      invalidRows: parsed.invalidRows,
      months,
      range: parsed.range,
      source: parsed.source,
      diff,
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export interface AttendanceDay {
  workDate: string;
  punches: string[];
  /** 手动考勤时长（小时）；null = 按打卡自动计算 */
  manualHours: number | null;
  /** 手动加班时长（小时）；null = 按打卡自动计算 */
  manualOvertime: number | null;
}

/** MySQL 的 decimal 回来是字符串，统一转成数字，null 保持 null。 */
function toHoursOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 10) / 10 : null;
}

/** 某人某月的打卡记录：`month` 形如 2026-09。 */
export async function listAttendanceMonth(userId: number, month: string): Promise<AttendanceDay[]> {
  const pool = getPool();
  const [rows] = await pool.query<
    Array<{ work_date: string; punches: string; manual_hours: unknown; manual_overtime: unknown } & RowDataPacket>
  >(
    'SELECT `work_date`,`punches`,`manual_hours`,`manual_overtime` FROM `attendance_day` WHERE `user_id` = ? AND `work_date` LIKE ? ORDER BY `work_date` ASC',
    [userId, `${month}-%`],
  );
  return rows.map(toAttendanceDay);
}

/**
 * 某人全部打卡记录（升序）。
 *
 * 离职扣除要用：扣除从「最后一次考勤」往前吃，可能跨月，只看当前月份会算错 ——
 * 最后一天扣不完的那一截得落到上个月去。
 *
 * 上限 5000 行（约 13 年满勤）：正常一辈子也用不到，纯粹是防止历史脏数据
 * 把接口拖成几秒。
 */
export async function listAttendanceDays(userId: number): Promise<AttendanceDay[]> {
  const pool = getPool();
  const [rows] = await pool.query<
    Array<{ work_date: string; punches: string; manual_hours: unknown; manual_overtime: unknown } & RowDataPacket>
  >(
    'SELECT `work_date`,`punches`,`manual_hours`,`manual_overtime` FROM `attendance_day` WHERE `user_id` = ? ORDER BY `work_date` DESC LIMIT 5000',
    [userId],
  );
  return rows.map(toAttendanceDay).reverse();
}

function toAttendanceDay(row: {
  work_date: string;
  punches: string;
  manual_hours: unknown;
  manual_overtime: unknown;
}): AttendanceDay {
  return {
    workDate: row.work_date,
    punches: String(row.punches ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    manualHours: toHoursOrNull(row.manual_hours),
    manualOvertime: toHoursOrNull(row.manual_overtime),
  };
}

/** 手动时长的合法区间：一天最多 24 小时，一位小数。 */
const MAX_MANUAL_HOURS = 24;

/**
 * 考勤日期必须是真实存在的一天。
 *
 * 只校验 `YYYY-MM-DD` 的形状不够：`2026-13-40` 在非严格 sql_mode 下会被 MySQL
 * 悄悄写成 `0000-00-00`，日历上就会多出一行谁也看不见、也删不掉的记录。
 */
export function normalizeWorkDate(value: unknown): string {
  const workDate = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) throw new ApiError('考勤日期格式不正确');
  const [year, month, day] = workDate.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new ApiError('考勤日期不正确');
  }
  return workDate;
}

function normalizeManualHours(value: unknown, label: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_MANUAL_HOURS) {
    throw new ApiError(`${label}需要在 0 到 ${MAX_MANUAL_HOURS} 小时之间`);
  }
  return Math.round(num * 10) / 10;
}

/** 单日 / 批量共用的写入逻辑：连接池和事务连接都能传进来。 */
interface Queryable {
  query(sql: string, values: unknown[]): Promise<unknown>;
}

async function writeManualHours(
  db: Queryable,
  userId: number,
  workDate: string,
  manualHours: number | null,
  manualOvertime: number | null,
  ts: number,
): Promise<void> {
  if (manualHours === null && manualOvertime === null) {
    await db.query(
      'UPDATE `attendance_day` SET `manual_hours` = NULL, `manual_overtime` = NULL, `update_time` = ? WHERE `user_id` = ? AND `work_date` = ?',
      [ts, userId, workDate],
    );
    await db.query(
      "DELETE FROM `attendance_day` WHERE `user_id` = ? AND `work_date` = ? AND `punches` = ''",
      [userId, workDate],
    );
    return;
  }

  await db.query(
    "INSERT INTO `attendance_day` (`user_id`,`work_date`,`punches`,`source`,`update_time`,`manual_hours`,`manual_overtime`) VALUES (?, ?, '', 'manual', ?, ?, ?) ON DUPLICATE KEY UPDATE `manual_hours`=VALUES(`manual_hours`), `manual_overtime`=VALUES(`manual_overtime`), `update_time`=VALUES(`update_time`)",
    [userId, workDate, ts, manualHours, manualOvertime],
  );
}

/**
 * 手动改某天的考勤时长 / 加班时长。
 *
 * 传 null 表示这一项回到「按打卡自动计算」。两项都传 null 时只清值，顺手把
 * 手工补出来的空打卡行删掉 —— 这种行没有打卡内容，留着会让「本月有无数据」
 * 的判断凭空变成 true，把整月都标成缺卡。
 *
 * 重新导入时这批人当月的行会被整月 DELETE 再 INSERT，手动值随之消失，
 * 这就是「重导后按报表计算」的实现方式，不需要额外清理逻辑。
 */
export async function saveAttendanceManual(
  userId: number,
  workDate: string,
  hours: unknown,
  overtime: unknown,
): Promise<{ manualHours: number | null; manualOvertime: number | null }> {
  if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');
  const day = normalizeWorkDate(workDate);

  const manualHours = normalizeManualHours(hours, '考勤时长');
  const manualOvertime = normalizeManualHours(overtime, '加班时长');
  await writeManualHours(getPool(), userId, day, manualHours, manualOvertime, nowSeconds());
  return { manualHours, manualOvertime };
}

/** 批量改的上限：一个月 31 天，两月一起改也够用，避免一次请求写太多行。 */
const MAX_BATCH_DAYS = 62;

export interface AttendanceBatchSaved {
  workDate: string;
  manualHours: number | null;
  manualOvertime: number | null;
}

/**
 * 批量改某人若干天的考勤时长 / 加班时长。
 *
 * 整批放在一个事务里：三十来天里有一条不合法就整批不写，否则日历上会出现
 * 「改了一半」的状态，比不改更让人困惑。同一天出现多次以最后一条为准。
 */
export async function saveAttendanceManualBatch(
  userId: number,
  items: unknown,
): Promise<AttendanceBatchSaved[]> {
  if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');
  if (!Array.isArray(items) || items.length === 0) throw new ApiError('请先选择要修改的日期');
  if (items.length > MAX_BATCH_DAYS) throw new ApiError(`一次最多修改 ${MAX_BATCH_DAYS} 天`);

  const byDate = new Map<string, { manualHours: number | null; manualOvertime: number | null }>();
  for (const raw of items) {
    const item = (raw ?? {}) as { workDate?: unknown; hours?: unknown; overtime?: unknown };
    const workDate = normalizeWorkDate(item.workDate);
    byDate.set(workDate, {
      manualHours: normalizeManualHours(item.hours, '考勤时长'),
      manualOvertime: normalizeManualHours(item.overtime, '加班时长'),
    });
  }

  const connection = await getPool().getConnection();
  const ts = nowSeconds();
  try {
    await connection.beginTransaction();
    for (const [workDate, value] of byDate) {
      await writeManualHours(
        connection,
        userId,
        workDate,
        value.manualHours,
        value.manualOvertime,
        ts,
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  return [...byDate.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([workDate, value]) => ({ workDate, ...value }));
}
