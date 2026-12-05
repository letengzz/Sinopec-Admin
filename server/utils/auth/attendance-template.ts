/**
 * 考勤导出模板：存取 + 按月填表。
 *
 * 模板是管理员上传的分包考勤表原件，导出时原样打开再填数（见 attendance-sheet.ts）。
 * 这里只负责两件事：
 *   1. 模板的增删查（二进制存库，避免部署换机器丢文件）；
 *   2. 把「某人某月每天记多少小时」算出来，交给渲染层。
 *
 * 工时口径与页面完全一致：同一套判定函数（app/utils/attendance.ts）+ 页面上传上来的
 * 当前设置，所以导出的数字和日历上看到的一模一样，包括手动改过的时长。
 */
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import {
  judgeAttendanceDay,
  resolveDayHours,
  settingsForMonth,
} from '../../../app/utils/attendance';
import {
  applyDeductionToMonth,
  deductionHoursOf,
  planAttendanceDeduction,
  standardWorkMinutes,
  type AttendanceDeductionEntry,
} from '../../../app/utils/attendance-deduction';
import {
  normalizeAttendanceSettings,
  standardDayHoursOf,
} from './attendance-rule-settings';
import { renderAttendanceWorkbook, type AttendanceExportPerson } from '../attendance-sheet';
import { collectDepartmentIds } from './department-scope';
import { decryptSecretSafe } from '../security/secret-crypto';
import { SECRET_FIELDS, toSalaryAmount } from './user-service';
import { nowSeconds } from './token';

/** 模板文件大小上限：一份考勤表原件也就几十 KB。 */
export const MAX_ATTENDANCE_TEMPLATE_BYTES = 5 * 1024 * 1024;
/** 模板数量上限：再多也记不住哪个是哪个。 */
export const MAX_ATTENDANCE_TEMPLATE_COUNT = 20;
/** 单次导出的月份上限：一年多，够用且不会把接口拖垮。 */
const MAX_EXPORT_MONTHS = 12;

export interface AttendanceTemplateMeta {
  id: number;
  name: string;
  fileName: string;
  size: number;
  createTime: number;
  creatorName: string;
}

interface TemplateRow extends RowDataPacket {
  id: number;
  name: string;
  file_name: string;
  size: number;
  create_time: number;
  creator_name: string;
}

function toMeta(row: TemplateRow): AttendanceTemplateMeta {
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    fileName: String(row.file_name ?? ''),
    size: Number(row.size ?? 0),
    createTime: Number(row.create_time ?? 0),
    creatorName: String(row.creator_name ?? ''),
  };
}

/** 模板列表：新的在前，导出弹窗默认选第一个。 */
export async function listAttendanceTemplates(): Promise<AttendanceTemplateMeta[]> {
  const pool = getPool();
  const [rows] = await pool.query<TemplateRow[]>(
    'SELECT `id`,`name`,`file_name`,`size`,`create_time`,`creator_name` FROM `attendance_export_template` ORDER BY `id` DESC',
  );
  return rows.map(toMeta);
}

/** xlsx 是 zip，开头必须是 PK；顺手挡掉改了扩展名的图片/文档。 */
function assertWorkbookBuffer(buffer: Buffer, fileName: string): void {
  if (!/\.(xlsx|xlsm)$/i.test(fileName)) {
    throw new ApiError('模板只支持 .xlsx 格式（.xls 请先另存为 .xlsx）');
  }
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new ApiError('文件内容不是有效的 Excel 工作簿');
  }
}

export async function saveAttendanceTemplate(
  buffer: Buffer,
  fileName: string,
  admin: { id: number; username: string; nickname?: string },
): Promise<AttendanceTemplateMeta> {
  if (buffer.length === 0) throw new ApiError('文件内容为空');
  if (buffer.length > MAX_ATTENDANCE_TEMPLATE_BYTES) {
    throw new ApiError(
      `模板文件不能超过 ${Math.round(MAX_ATTENDANCE_TEMPLATE_BYTES / 1024 / 1024)}MB`,
    );
  }
  assertWorkbookBuffer(buffer, fileName);

  const pool = getPool();
  const [countRows] = await pool.query<Array<{ total: number } & RowDataPacket>>(
    'SELECT COUNT(*) AS `total` FROM `attendance_export_template`',
  );
  if (Number(countRows[0]?.total ?? 0) >= MAX_ATTENDANCE_TEMPLATE_COUNT) {
    throw new ApiError(`最多保存 ${MAX_ATTENDANCE_TEMPLATE_COUNT} 个模板，请先删除不用的`);
  }

  const name = fileName.replace(/\.[^.]+$/u, '').slice(0, 100) || '考勤模板';
  const ts = nowSeconds();
  const creatorName = (admin.nickname || admin.username).slice(0, 50);
  const [result] = await pool.query<ResultSetHeader>(
    'INSERT INTO `attendance_export_template` (`name`,`file_name`,`content`,`size`,`creator_id`,`creator_name`,`create_time`) VALUES (?,?,?,?,?,?,?)',
    [name, fileName.slice(0, 200), buffer, buffer.length, admin.id, creatorName, ts],
  );

  return {
    id: Number(result.insertId),
    name,
    fileName: fileName.slice(0, 200),
    size: buffer.length,
    createTime: ts,
    creatorName,
  };
}

export async function deleteAttendanceTemplate(id: number): Promise<void> {
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('模板不存在');
  const pool = getPool();
  const [result] = await pool.query<ResultSetHeader>(
    'DELETE FROM `attendance_export_template` WHERE `id` = ?',
    [id],
  );
  if (result.affectedRows === 0) throw new ApiError('模板不存在或已被删除');
}

async function loadTemplateContent(id: number): Promise<Buffer> {
  const pool = getPool();
  const [rows] = await pool.query<Array<{ content: Buffer } & RowDataPacket>>(
    'SELECT `content` FROM `attendance_export_template` WHERE `id` = ?',
    [id],
  );
  const content = rows[0]?.content;
  if (!content) throw new ApiError('模板不存在，请重新上传');
  return Buffer.isBuffer(content) ? content : Buffer.from(content);
}

interface AttendanceRow extends RowDataPacket {
  user_id: number;
  work_date: string;
  punches: string;
  manual_hours: unknown;
  manual_overtime: unknown;
  nickname: string;
  id_card: string;
  position: string;
}

function toOverride(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export interface AttendanceExportInput {
  templateId: number;
  /** YYYY-MM，升序 */
  months: string[];
  /** 项目（部门树根）id；为空 = 这些月份里有考勤记录的所有人 */
  projectId?: number;
  /** 人员顺序（user id 列表）；为空 = 按岗位 + 姓名 */
  userOrder?: number[];
  /**
   * 按月的人员顺序：{ '2026-09': [id...] }。
   *
   * 多个月份导出时每个月是独立的一张表，名单也可能不一样，所以顺序按月各存一份；
   * 某个没有的月份退回 userOrder，再没有就按岗位 + 姓名。
   */
  userOrders?: unknown;
  settings?: unknown;
  /** 每页最多几个人（只影响导出排版）；≤0 / 空 = 按模板一页的块数 */
  pageSize?: number;
}

/**
 * 某个项目（含下级项目）里的所有账号。
 *
 * 不按状态过滤：考勤表是「当月在这个项目干过活的人」的凭证，账号停用了
 * 不代表他那个月没上班，漏掉一个人表就交不上去。
 *
 * 归属只看 `user_department`：`user.department_id` 已删，主项目是 `is_primary` 那一行。
 * 以前这里只查关联表、而导入只写列，于是「石家庄炼化 21 个人只导出来 5 个」。
 */
async function listProjectUserIds(projectId: number): Promise<number[]> {
  const pool = getPool();
  const [departments] = await pool.query<Array<{ id: number; pid: number } & RowDataPacket>>(
    'SELECT `id`,`pid` FROM `department`',
  );
  const departmentIds = collectDepartmentIds(departments, projectId);
  if (departmentIds.length === 0) return [];

  const [rows] = await pool.query<Array<{ user_id: number } & RowDataPacket>>(
    'SELECT DISTINCT `user_id` FROM `user_department` WHERE `department_id` IN (?)',
    [departmentIds],
  );
  return rows.map((row) => Number(row.user_id)).filter((id) => Number.isInteger(id) && id > 0);
}

export interface AttendanceExportResult {
  fileName: string;
  mime: string;
  base64: string;
  months: string[];
  /** 每个月填了多少人，用来在页面上回一句「导出了谁」 */
  peopleByMonth: Array<{ month: string; people: number }>;
}

function normalizeMonths(input: unknown): string[] {
  const list = Array.isArray(input) ? input : [];
  const months = [
    ...new Set(
      list
        .map((item) => String(item ?? '').trim())
        .filter((item) => /^\d{4}-(0[1-9]|1[0-2])$/.test(item)),
    ),
  ].sort();
  if (months.length === 0) throw new ApiError('请选择要导出的月份');
  if (months.length > MAX_EXPORT_MONTHS) {
    throw new ApiError(`一次最多导出 ${MAX_EXPORT_MONTHS} 个月`);
  }
  return months;
}

/** 某个月该出现在表里的人：当月有记录的人，按岗位 + 姓名排。 */
interface PersonDays {
  userId: number;
  name: string;
  idCard: string;
  position: string;
  hours: number[];
  overtime: number[];
}

/**
 * 项目（部门树根）里的人和对应的 SQL 片段。
 *
 * 项目下一个人都没挂时返回「永假」条件：此时既不该报「该项目没有人员」（账号还没
 * 分配项目很常见），也**不能**退化成不加条件 —— 那会把全公司的人都导进一个项目的
 * 考勤表里。没人就导出空表，上层照旧提示「所选月份没有考勤记录可导出」。
 */
async function projectUserClause(projectId: number): Promise<{ clause: string; userIds: number[] }> {
  if (!Number.isInteger(projectId) || projectId <= 0) return { clause: '', userIds: [] };
  const userIds = await listProjectUserIds(projectId);
  if (userIds.length === 0) return { clause: ' AND 1 = 0', userIds: [] };
  return { clause: ' AND `user_id` IN (?)', userIds };
}

/** 岗位 + 姓名的默认顺序（中文按拼音）。 */
function compareByPositionThenName(
  a: { name: string; position: string },
  b: { name: string; position: string },
): number {
  return (
    a.position.localeCompare(b.position, 'zh-Hans-CN') ||
    a.name.localeCompare(b.name, 'zh-Hans-CN')
  );
}

/**
 * 按「人员顺序」排一遍。
 *
 * 顺序表里没有的人（调完顺序又加了月份，才出现的人）接在末尾，彼此仍按
 * 岗位 + 姓名；这样已经排好的相对位置不会因为改了月份被打乱。
 */
export function orderExportPeople<T extends { userId: number; name: string; position: string }>(
  people: readonly T[],
  order: unknown,
): T[] {
  const ranks = new Map<number, number>();
  (Array.isArray(order) ? order : []).forEach((item, index) => {
    const id = Number(item);
    if (Number.isInteger(id) && id > 0 && !ranks.has(id)) ranks.set(id, index);
  });

  return [...people].sort((a, b) => {
    const rankA = ranks.get(a.userId) ?? Number.MAX_SAFE_INTEGER;
    const rankB = ranks.get(b.userId) ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) return rankA - rankB;
    return compareByPositionThenName(a, b);
  });
}

/** 导出弹窗「调整人员顺序」用的名单。 */
export interface AttendanceExportPersonOption {
  id: number;
  name: string;
  position: string;
}

/**
 * 这次导出会出现哪些人 —— 顺序表里列出的人必须和最终表里的一模一样。
 *
 * 过滤条件与 buildAttendanceExport 同源（月份 + 项目），只是不取打卡明细。
 */
export async function listAttendanceExportPeople(input: {
  months: unknown;
  projectId?: unknown;
}): Promise<AttendanceExportPersonOption[]> {
  const months = normalizeMonths(input.months);
  const projectId = Number(input.projectId ?? 0);
  const monthClause = months.map(() => '`work_date` LIKE ?').join(' OR ');
  const params: unknown[] = months.map((month) => `${month}-%`);

  const filter = await projectUserClause(projectId);
  if (filter.userIds.length > 0) params.push(filter.userIds);

  const pool = getPool();
  const [rows] = await pool.query<AttendanceRow[]>(
    `SELECT u.\`id\` AS \`user_id\`,u.\`nickname\`,u.\`position\`
       FROM \`attendance_day\` d
       JOIN \`user\` u ON u.\`id\` = d.\`user_id\`
      WHERE (${monthClause})${filter.clause}
      GROUP BY u.\`id\`,u.\`nickname\`,u.\`position\``,
    params,
  );

  return rows
    .map((row) => ({
      id: Number(row.user_id),
      name: String(row.nickname ?? ''),
      position: String(row.position ?? ''),
    }))
    .sort(compareByPositionThenName);
}

/**
 * 某个月该用哪一份顺序表。
 *
 * 前端按月各存一份（{ '2026-09': [...] }）；只传了全局 userOrder 的调用方
 * 当作「每个月都用它」，与改造前的行为一致。
 */
export function monthOrderOf(
  input: { userOrder?: unknown; userOrders?: unknown },
  month: string,
): unknown {
  const map = (input.userOrders ?? {}) as Record<string, unknown>;
  const scoped = map[month];
  return Array.isArray(scoped) ? scoped : input.userOrder;
}

interface DeductionRow extends RowDataPacket {
  user_id: number;
  work_date: string;
  punches: string;
  manual_hours: unknown;
  manual_overtime: unknown;
  deduction_amount: string | number | null;
  attendance_salary: string | number | null;
}

/**
 * 离职扣除要扣哪些天：金额 → 工时 → 落到具体日期，口径与考勤页完全一致。
 *
 * 关键点：读的是这些人**全部**的打卡记录，不受导出月份限制。扣除从最后一次有工时的
 * 考勤日往前吃，只查导出月份就会算错开始扣的那一天，跨月的那笔钱会落到错误的月份上。
 *
 * 没勾选「离职人员扣除金额」、没填金额、日工资也没定薪的人，一律不出现在结果里 ——
 * 算不出工时就不扣，和 `deductionHoursOf` 的返回 0 是同一套判断。
 */
async function loadDeductionEntries(
  userIds: readonly number[],
  settings: ReturnType<typeof normalizeAttendanceSettings>,
): Promise<Map<number, AttendanceDeductionEntry[]>> {
  const plans = new Map<number, AttendanceDeductionEntry[]>();
  if (!settings.deductAmount || userIds.length === 0) return plans;

  const [rows] = await getPool().query<DeductionRow[]>(
    `SELECT d.\`user_id\`,d.\`work_date\`,d.\`punches\`,d.\`manual_hours\`,d.\`manual_overtime\`,
            u.\`deduction_amount\`,u.\`attendance_salary\`
       FROM \`attendance_day\` d
       JOIN \`user\` u ON u.\`id\` = d.\`user_id\`
      WHERE d.\`user_id\` IN (?)
        AND u.\`deduction_amount\` > 0
        AND u.\`attendance_salary\` > 0`,
    [[...userIds]],
  );

  const daysByUser = new Map<number, Array<{ workDate: string; hours: number }>>();
  const wageByUser = new Map<number, { amount: number | null; dailyWage: number | null }>();
  for (const row of rows) {
    const userId = Number(row.user_id);
    const workDate = String(row.work_date);
    const punches = String(row.punches ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    // 每天按它自己那个月的作息判：8 月和 9 月的上班时间可能不是同一个。
    const resolved = resolveDayHours(
      judgeAttendanceDay(punches, settingsForMonth(settings, workDate.slice(0, 7))),
      {
        hours: toOverride(row.manual_hours),
        overtime: toOverride(row.manual_overtime),
      },
    );
    const days = daysByUser.get(userId) ?? [];
    // 可扣的是一天的「正班 + 加班」：离职那天干了 4 小时正班 + 2 小时加班，就有 6 小时可扣。
    days.push({ workDate, hours: resolved.hours + resolved.overtime });
    daysByUser.set(userId, days);
    if (!wageByUser.has(userId)) {
      wageByUser.set(userId, {
        amount: toSalaryAmount(row.deduction_amount),
        dailyWage: toSalaryAmount(row.attendance_salary),
      });
    }
  }

  for (const [userId, days] of daysByUser) {
    const wage = wageByUser.get(userId);
    // 折算用「最后一次考勤所在月」的作息：钱罚在那个月，扣也从那一天往前吃。
    const anchorMonth = days.reduce((last, day) => (day.workDate > last ? day.workDate : last), '');
    const standardMinutes = standardWorkMinutes(
      settingsForMonth(settings, anchorMonth.slice(0, 7)),
    );
    const hours = deductionHoursOf(wage?.amount ?? null, wage?.dailyWage ?? null, standardMinutes);
    if (hours <= 0) continue;
    const plan = planAttendanceDeduction(hours, days);
    if (plan.entries.length > 0) plans.set(userId, plan.entries);
  }
  return plans;
}

export async function buildAttendanceExport(
  input: AttendanceExportInput,
): Promise<AttendanceExportResult> {
  const months = normalizeMonths(input.months);
  const templateId = Number(input.templateId);
  if (!Number.isInteger(templateId) || templateId <= 0) throw new ApiError('请选择导出模板');

  const settings = normalizeAttendanceSettings(input.settings);
  const projectId = Number(input.projectId ?? 0);

  const pool = getPool();
  const monthClause = months.map(() => '`work_date` LIKE ?').join(' OR ');
  const params: unknown[] = months.map((month) => `${month}-%`);
  const filter = await projectUserClause(projectId);
  if (filter.userIds.length > 0) params.push(filter.userIds);
  const userClause = filter.clause;

  const [rows] = await pool.query<AttendanceRow[]>(
    `SELECT d.\`user_id\`,d.\`work_date\`,d.\`punches\`,d.\`manual_hours\`,d.\`manual_overtime\`,
            u.\`nickname\`,u.\`id_card\`,u.\`position\`
       FROM \`attendance_day\` d
       JOIN \`user\` u ON u.\`id\` = d.\`user_id\`
      WHERE (${monthClause})${userClause}`,
    params,
  );

  // 按「月 → 人」聚合；当天工时/加班在这里就地算好，渲染层只管填格子。
  const byMonth = new Map<string, Map<number, PersonDays>>();
  for (const month of months) byMonth.set(month, new Map());
  const exportUserIds = new Set<number>();

  for (const row of rows) {
    const month = String(row.work_date).slice(0, 7);
    const bucket = byMonth.get(month);
    if (!bucket) continue;
    exportUserIds.add(Number(row.user_id));

    const [yearText = '1970', monthText = '1'] = month.split('-');
    const days = new Date(Number(yearText), Number(monthText), 0).getDate();
    let person = bucket.get(Number(row.user_id));
    if (!person) {
      person = {
        userId: Number(row.user_id),
        name: String(row.nickname ?? ''),
        idCard: decryptSecretSafe(String(row.id_card ?? ''), SECRET_FIELDS.idCard),
        position: String(row.position ?? ''),
        hours: Array.from({ length: days }, () => 0),
        overtime: Array.from({ length: days }, () => 0),
      };
      bucket.set(person.userId, person);
    }

    const day = Number(String(row.work_date).slice(8, 10));
    if (!Number.isInteger(day) || day < 1 || day > days) continue;

    const punches = String(row.punches ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    // 上下班时间按月可能不同：这一天按它所属月份的作息判，不能用默认时间一把算完。
    const verdict = judgeAttendanceDay(punches, settingsForMonth(settings, month));
    const resolved = resolveDayHours(verdict, {
      hours: toOverride(row.manual_hours),
      overtime: toOverride(row.manual_overtime),
    });
    person.hours[day - 1] = resolved.hours;
    person.overtime[day - 1] = resolved.overtime;
  }

  // 离职扣除：先把「扣几小时、扣在哪几天」算出来，再往每个月的格子里减。
  // 日历上写着扣 8 小时、导出的表里还是满勤，交上去的表就白做了。
  const deductionEntries = await loadDeductionEntries([...exportUserIds], settings);

  const sheets = months.map((month) => {
    const ordered = orderExportPeople(
      [...(byMonth.get(month)?.values() ?? [])],
      monthOrderOf(input, month),
    );
    const people = ordered.map<AttendanceExportPerson>((person) => {
      const entries = deductionEntries.get(person.userId);
      if (entries) applyDeductionToMonth(person, month, entries);
      return {
        name: person.name,
        idCard: person.idCard,
        position: person.position,
        hours: person.hours,
        overtime: person.overtime,
      };
    });
    // 折工日的分母也按月：8 月一天 9 小时、9 月一天 8 小时，各算各的。
    return { month, people, dayDivisor: standardDayHoursOf(settingsForMonth(settings, month)) };
  });

  const empty = sheets.filter((sheet) => sheet.people.length === 0);
  if (empty.length === sheets.length) throw new ApiError('所选月份没有考勤记录可导出');

  const template = await loadTemplateContent(templateId);
  // 「工时合计」= 两行小计之和 ÷ 一天几个工时。分母由每月那张表自己带（见上面的 dayDivisor），
  // 不照抄模板里的数字：模板是上一家用 07:00-11:30 + 13:00-17:30 排的，改设置就过期。
  const buffer = await renderAttendanceWorkbook(template, sheets, { pageSize: input.pageSize });

  return {
    fileName: exportFileName(months),
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    base64: buffer.toString('base64'),
    months,
    peopleByMonth: sheets.map((sheet) => ({ month: sheet.month, people: sheet.people.length })),
  };
}

function exportFileName(months: string[]): string {
  const label = (month: string): string => {
    const [year = '', monthPart = ''] = month.split('-');
    return `${year}年${Number(monthPart)}月`;
  };
  const range =
    months.length === 1
      ? label(months[0]!)
      : `${label(months[0]!)}-${label(months[months.length - 1]!)}`;
  return `分包考勤表-${range}.xlsx`;
}
