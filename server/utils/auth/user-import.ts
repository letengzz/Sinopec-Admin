/**
 * 账号批量导入 / 导出。
 *
 * 一条铁律：**解析和写入都发生在服务端**。浏览器只负责把文件原样传上来、
 * 再把预览结果画出来 —— 前端算出来的「这行能不能导」永远只是提示，
 * 真正生效的是这里。
 *
 * 导入分成三步，分别对应三个纯函数边界：
 *   1. `parseUserImportFile`  —— 只读 Excel，不碰库：字节 → 原始单元格；
 *   2. `prepareUserImport`    —— 校验 + 解析冲突：原始单元格 → 带结论的行；
 *   3. `applyUserImport`      —— 一个事务写库，按策略处理冲突。
 *
 * 为什么冲突判定要在写入前一次性算完：策略是「遇到冲突怎么办」，
 * 而「有没有冲突」必须先在整张表里查一遍（含文件内互相重复），
 * 否则同一份文件里两行写同一个账号，第二行会在写库时才发现。
 *
 * 事务语义：整批导入共用一个事务。「停止导入」= 回滚全部，
 * 不会出现「导了一半」这种既不能重试也不好排查的中间状态。
 */
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import * as XLSX from 'xlsx';
import { pinyin } from 'pinyin-pro';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import { isDepartmentVisible, resolveDepartmentScope } from './department-scope';
import {
  insertUserDepartments,
  primaryDepartmentSql,
  setPrimaryDepartment,
  syncUserDepartments,
} from './user-department';
import { canAssignRole, listRoleRows } from './role-service';
import { hashPassword, STRONG_PASSWORD_MIN_LENGTH } from './password';
import {
  ID_CARD_PATTERN,
  inspectUsersForImport,
  maskBankAccount,
  maskBankCode,
  maskIdCard,
  MAX_SALARY,
  SECRET_FIELDS,
  type Gender,
  type UserExportRow,
} from './user-service';
import { nowSeconds } from './token';
import type { AdminContext } from './rbac';
import { encryptSecret } from '../security/secret-crypto';
import { assertSpreadsheetReadable, clampCellText } from '../spreadsheet-guard';

/** 一次最多导入的行数：再多就该走「数据迁移」，而不是在浏览器里点一下。 */
export const MAX_IMPORT_ROWS = 500;
/** 文件大小上限，和 Nginx 默认的 1MB 相比留足余量，又不至于让解析占满内存。 */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
/** 列数上限：模板只有 11 列，留到 64 列给「自己加了备注列」的人。 */
export const MAX_IMPORT_COLUMNS = 64;
/**
 * 交给解析器的行数上限。
 *
 * 比 `MAX_IMPORT_ROWS` 多留一截，是为了**还能检测出「行数超了」**：
 * 解析器只读前这么多行，读满了我们才能判断「不止这些」，从而给出明确报错；
 * 如果正好卡在 500，超一行的文件会读成「刚好 500 行」而被静默截断。
 */
const PARSE_ROW_LIMIT = MAX_IMPORT_ROWS + 20;

const USERNAME_MIN = 3;
const USERNAME_MAX = 20;
const USERNAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MOBILE_PATTERN = /^[0-9+\-() ]{5,20}$/;

// --- 账号自动生成 -------------------------------------------------------------

/**
 * 账号规则：姓名拼音首字母小写 + 手机号后 4 位。
 *
 * 例：侯佳成 / 13800001234 → `hjc1234`。
 *
 * 为什么放在服务端算：账号是写进库的主键性凭据，生成规则必须和「能不能导入」
 * 一起判，放在浏览器里算就会出现「预览说能导、写库时账号不合规」。
 *
 * 非汉字字符（英文名、间隔号）按原字符取首字母再过滤掉非字母数字，
 * 「欧阳·娜娜」→ `oynn`，重名风险由导入时的重复检查兜底。
 */
export function suggestImportUsername(nickname: string, mobile: string): string {
  const initials = pinyin(nickname.trim(), { pattern: 'first', toneType: 'none', type: 'array' })
    .join('')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const tail = mobile.replace(/\D/g, '').slice(-4);
  return `${initials}${tail}`;
}

/** 一行的账号从哪来：手填优先，留空才按规则生成。 */
export interface ResolvedUsername {
  value: string;
  /** true = 由姓名 + 手机号生成（预览里据此说明，重复时的提示也不同） */
  generated: boolean;
  /** 生成失败的原因，空串表示没出错 */
  error: string;
}

/**
 * 决定这一行用什么账号。
 *
 * 留空生成不是「偷懒的默认值」，而是现实里的常态：几百号人的工资表、花名册
 * 里本来就没有登录账号，硬要人工编号只会逼出 `user001` 这种谁也记不住的账号。
 */
export function resolveImportUsername(cells: Record<ImportField, string>): ResolvedUsername {
  const typed = cells.username.trim();
  if (typed) return { value: typed, generated: false, error: '' };

  const nickname = cells.nickname.trim();
  if (!nickname) return { value: '', generated: false, error: '账号为空，且没有填写姓名，无法自动生成账号' };

  const digits = cells.mobile.replace(/\D/g, '');
  if (digits.length < 4) {
    return {
      value: '',
      generated: false,
      error: '账号为空，且手机号不足 4 位，无法自动生成账号；请补全手机号或手动填写账号',
    };
  }

  const value = suggestImportUsername(nickname, cells.mobile);
  // 姓名是纯符号时首字母会被过滤干净，只剩手机号后 4 位 —— 那种「账号」没人认得出来。
  const unusable =
    !/[a-z]/.test(value) ||
    !USERNAME_PATTERN.test(value) ||
    value.length < USERNAME_MIN ||
    value.length > USERNAME_MAX;
  if (unusable) {
    return { value: '', generated: false, error: `账号为空，自动生成的「${value}」不符合账号规则，请手动填写` };
  }
  return { value, generated: true, error: '' };
}

// --- 列定义 ------------------------------------------------------------------

/**
 * 模板只收「人事资料」。
 *
 * 密码、角色、状态**都不在模板里**：
 *   · 密码 —— 统一初始口令 + 首次登录强制修改（`must_change_password`），
 *     让一百个人各填一个「123456」比统一口令更糟：谁也管不住，还会污染口令复用；
 *   · 角色 —— 新建账号一律「普通用户」（最小权限），提权是管理动作，
 *     应该在「分配角色」里一个一个点，而不是藏在一张 Excel 的某一列里；
 *   · 状态 —— 导入就是「把人加进来」，一律启用；停用是另一个有审计的动作。
 *
 * 身份证号则必须收：钉钉考勤导入按「姓名 + 身份证号」匹配人，
 * 缺了它，这批人导进来也打不上卡。
 */
export const IMPORT_FIELDS = [
  'username',
  'nickname',
  'idCard',
  'position',
  'attendanceSalary',
  'actualSalary',
  'bankName',
  'bankAccount',
  'bankCode',
  'email',
  'mobile',
  'gender',
  'department',
] as const;

export type ImportField = (typeof IMPORT_FIELDS)[number];

/** 模板里的表头文案（带 * 表示必填，解析时会去掉）。 */
const COLUMN_TITLES: Record<ImportField, string> = {
  username: '账号（可留空）',
  nickname: '姓名',
  idCard: '身份证号',
  position: '职位',
  attendanceSalary: '考勤工资',
  actualSalary: '实际工资',
  bankName: '开户行名称',
  bankAccount: '工资银行账号',
  bankCode: '银行行号',
  email: '邮箱',
  mobile: '手机号',
  gender: '性别',
  department: '项目',
};

/**
 * 表头别名。人工填表时表头几乎不会和模板一字不差，
 * 这里认几种常见写法，认不出来才报「表头缺失」。
 */
const HEADER_ALIASES: Record<ImportField, readonly string[]> = {
  username: ['账号', '用户名', '登录账号', '登录名', 'username', 'account'],
  nickname: ['姓名', '昵称', '名称', 'nickname', 'name'],
  idCard: ['身份证号', '身份证', '身份证号码', '证件号', '证件号码', 'idcard', 'id card', 'id number'],
  position: ['职位', '岗位', '职务', 'position', 'job title', 'jobtitle', 'job', 'title'],
  // 「工资」这两个字本身太泛（有人会写「工资卡」），所以只认带限定词的表头。
  attendanceSalary: [
    '考勤工资',
    '考勤薪资',
    '考勤应发',
    '考勤工资(元)',
    'attendance salary',
    'attendancesalary',
  ],
  actualSalary: ['实际工资', '实发工资', '实发薪资', '实际薪资', 'actual salary', 'actualsalary'],
  // 「行号」只在银行列认；表格行号是只读导出列，不会被解析。
  bankName: ['开户行名称', '开户行', '开户银行', '银行名称', 'bank name', 'bankname', 'bank'],
  bankAccount: [
    '工资银行账号',
    '银行账号',
    '工资账号',
    '工资卡号',
    'bank account',
    'bankaccount',
    'account number',
  ],
  bankCode: ['银行行号', '开户行行号', '联行号', '行号', 'bank code', 'bankcode', 'cnaps'],
  email: ['邮箱', '电子邮箱', '邮件', 'email', 'mail'],
  mobile: ['手机号', '手机', '手机号码', '电话', '联系电话', 'mobile', 'phone'],
  gender: ['性别', 'gender', 'sex'],
  // 保留「部门」别名：老模板还能继续导入，但模板与说明统一说「项目」。
  department: ['项目', '所属项目', '项目名称', '部门', '所属部门', '部门名称', 'department', 'dept'],
};

/**
 * 已从模板里去掉的列。
 *
 * 老文件（以及「导出 → 改 → 再导入」的文件）里仍然会有这些表头。
 * 不报错、直接忽略 —— 导出本来就不该导不回来；但要把「这些列没生效」
 * 明确告诉操作人，否则他会以为角色/密码已经按表格写进去了。
 */
const RETIRED_HEADER_ALIASES: ReadonlyArray<{ label: string; aliases: readonly string[] }> = [
  { label: '密码', aliases: ['密码', '初始密码', '登录密码', 'password', 'pwd'] },
  { label: '角色', aliases: ['角色', '用户角色', '角色名称', 'role', 'roles'] },
  { label: '状态', aliases: ['状态', 'status'] },
];

/** `账号*` / `账号（必填）` / `Username ` 统一收成 `账号` / `username`。 */
function normalizeHeader(value: string): string {
  return value
    .replace(/[*＊]/g, '')
    .replace(/[（(][^)）]*[)）]/g, '')
    .replace(/[\s\u3000]/g, '')
    .toLowerCase();
}

const HEADER_LOOKUP = new Map<string, ImportField>();
for (const field of IMPORT_FIELDS) {
  for (const alias of HEADER_ALIASES[field]) HEADER_LOOKUP.set(normalizeHeader(alias), field);
}

const RETIRED_LOOKUP = new Map<string, string>();
for (const item of RETIRED_HEADER_ALIASES) {
  for (const alias of item.aliases) RETIRED_LOOKUP.set(normalizeHeader(alias), item.label);
}

// --- 类型 --------------------------------------------------------------------

export type UsernameStrategy = 'update' | 'skip' | 'abort';
export type ConflictStrategy = 'skip' | 'abort';

export interface UserImportStrategies {
  /** 账号已存在：修改数据 / 跳过该行 / 停止导入 */
  onUsername: UsernameStrategy;
  /** 邮箱已存在：跳过该行 / 停止导入 */
  onEmail: ConflictStrategy;
  /** 手机已存在：跳过该行 / 停止导入 */
  onMobile: ConflictStrategy;
}

export const DEFAULT_IMPORT_STRATEGIES: UserImportStrategies = {
  onUsername: 'skip',
  onEmail: 'skip',
  onMobile: 'skip',
};

/** 表单值 → 策略。认不出来的值退回默认，不让一个空字段把请求打挂。 */
export function normalizeImportStrategies(raw: unknown): UserImportStrategies {
  const value = (raw ?? {}) as Record<string, unknown>;
  const pick = <T extends string>(input: unknown, allowed: readonly T[], fallback: T): T =>
    typeof input === 'string' && (allowed as readonly string[]).includes(input) ? (input as T) : fallback;

  return {
    onUsername: pick(value.onUsername, ['update', 'skip', 'abort'] as const, 'skip'),
    onEmail: pick(value.onEmail, ['skip', 'abort'] as const, 'skip'),
    onMobile: pick(value.onMobile, ['skip', 'abort'] as const, 'skip'),
  };
}

// --- 统一初始口令 ------------------------------------------------------------

/** 覆盖初始口令的环境变量名。 */
export const IMPORT_DEFAULT_PASSWORD_ENV = 'IMPORT_DEFAULT_PASSWORD';

/**
 * 兜底初始口令。
 *
 * 写成常量而不是「每人一个随机串」：这一批账号是要被当面告知的
 * （打印一张表、或者 HR 发一条通知），随机串只会变成「大家都会抄错」。
 * 代价是它必须**只当门票**：新建账号同时置 `must_change_password = 1`，
 * 第一次登录不改密码就进不去别的页面。
 */
const FALLBACK_IMPORT_PASSWORD = 'Nomi@123456';

/**
 * 本次导入使用的初始口令。
 *
 * 配了 `IMPORT_DEFAULT_PASSWORD` 就用配置值，并且按强口令下限校验 ——
 * 「上线时忘了改兜底值」是最常见的弱口令来源，与其静默接受，不如直接报错
 * 让人把环境变量补上。
 */
export function resolveImportDefaultPassword(): string {
  const raw = (process.env[IMPORT_DEFAULT_PASSWORD_ENV] ?? '').trim();
  if (!raw) return FALLBACK_IMPORT_PASSWORD;
  if (raw.length < STRONG_PASSWORD_MIN_LENGTH) {
    throw new ApiError(
      `${IMPORT_DEFAULT_PASSWORD_ENV} 至少 ${STRONG_PASSWORD_MIN_LENGTH} 位，请修改环境变量后再导入`,
    );
  }
  return raw;
}

export interface ImportRawRow {
  /** 表格里的真实行号（表头是第 1 行，数据从第 2 行开始） */
  line: number;
  cells: Record<ImportField, string>;
}

export interface ImportPreviewRow {
  line: number;
  username: string;
  nickname: string;
  /** 身份证号：列表与预览一律只给脱敏值 */
  idCard: string;
  position: string;
  /** 考勤工资 / 实际工资（元），null = 表格里留空 */
  attendanceSalary: number | null;
  actualSalary: number | null;
  bankName: string;
  bankAccount: string;
  bankCode: string;
  email: string;
  mobile: string;
  gender: string;
  departmentName: string;
  /** 与库里已有账号的冲突标记（前端据此解释「为什么跳过/更新」） */
  conflicts: { username: boolean; email: boolean; mobile: boolean };
  /** 阻断性问题：这一行一定会失败，与策略无关 */
  errors: string[];
}

export interface ImportPreviewSummary {
  total: number;
  /** 没有任何问题、可以直接新增的行 */
  create: number;
  /** 账号已存在的行（按「用户已存在」策略处理） */
  username: number;
  /** 邮箱属于另一个账号的行 */
  email: number;
  /** 手机号属于另一个账号的行 */
  mobile: number;
  /** 有阻断性问题的行 */
  error: number;
}

export interface ImportPreview {
  total: number;
  summary: ImportPreviewSummary;
  rows: ImportPreviewRow[];
  /** 预览只回前 N 条，这里是被截掉的条数 */
  truncated: number;
}

export interface PreparedImportRow {
  line: number;
  username: string;
  nickname: string;
  idCard: string;
  position: string;
  /** 考勤工资 / 实际工资（元），null = 表格里留空 */
  attendanceSalary: number | null;
  actualSalary: number | null;
  bankName: string;
  bankAccount: string;
  bankCode: string;
  email: string;
  mobile: string;
  gender: Gender;
  departmentId: number;
  departmentName: string;
  /** 新建时分配的角色（默认「普通用户」），0 = 没解析出来（该行会报错） */
  roleId: number;
  errors: string[];
  /** 同名账号的 id，0 = 没有 */
  existingId: number;
  existingEmailId: number;
  existingMobileId: number;
}

export interface ImportOutcome {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  aborted: boolean;
  abortedLine: number;
  abortedReason: string;
  failures: Array<{ line: number; reason: string }>;
}

/** 预览最多回这么多行：抽屉里只是让人扫一眼「大概长什么样」。 */
const PREVIEW_LIMIT = 100;

// --- ① 解析 ------------------------------------------------------------------

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return clampCellText(value.trim());
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return clampCellText(String(value).trim());
}

/**
 * 读第一张工作表 → 行数组。
 *
 * 顺序上先过「网络边界」再过「解析器」：容器认不出来（不是 ZIP / OLE2）或解压后
 * 大得离谱的文件，在这里就被挡掉，解析器只处理结构合理、规模有界的输入。
 * 解析器本身是第三方代码，我们没法保证它面对任意字节都体面 ——
 * 能做的是不让它见到那些字节。
 *
 * `raw: false` 让单元格走「显示值」：手机号存成数字时不会变成 1.38E+10，
 * 日期也不会变成一个序号。代价是格式化的开销，对几百行可以忽略。
 */
export interface ParsedImportFile {
  rows: ImportRawRow[];
  /**
   * 文件里存在、但模板已不再支持的列（密码 / 角色 / 状态）。
   * 这些列不会生效，前端据此提示「你填的那几列没被读」。
   */
  ignoredColumns: string[];
}

export function parseUserImportFile(buffer: Buffer): ParsedImportFile {
  assertSpreadsheetReadable(buffer);

  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, {
      type: 'buffer',
      // 只解析第一张表：工作簿里的其它表对导入没有意义，越少解析越少暴露面。
      sheets: 0,
      // 行数封顶：几十万行的表格不会整本读进内存。
      sheetRows: PARSE_ROW_LIMIT,
      // 下面这些都是「用不到就不解析」的开关：公式不求值、单元格 HTML 不生成、
      // 样式与 VBA 工程不装载。少解析一类结构，就少一类结构上的开销与隐患。
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      bookVBA: false,
    });
  } catch {
    throw new ApiError('文件解析失败，请确认是有效的 Excel 文件');
  }

  const sheetName = workbook.SheetNames[0];
  const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  if (!sheet || !sheet['!ref']) throw new ApiError('文件里没有可读取的数据');

  const range = XLSX.utils.decode_range(sheet['!ref']);
  // `!ref` 是可以被随手写成 `A1:XFD1048576` 的，而 `sheet_to_json` 会按这个矩形
  // 铺满数组 —— 先按列宽拦一道，比事后看内存曲线便宜得多。
  const width = range.e.c - range.s.c + 1;
  if (width > MAX_IMPORT_COLUMNS) {
    throw new ApiError(`表格列数过多（${width} 列），请只保留模板中的列后再导入`);
  }
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: false,
    defval: '',
    blankrows: true,
  });

  // 表头不一定在第一行：模板被人删掉标题行是常事，往下找前三行。
  let headerIndex = -1;
  let columns: Partial<Record<ImportField, number>> = {};
  const ignoredColumns = new Set<string>();
  const scanLimit = Math.min(matrix.length, 5);
  for (let i = 0; i < scanLimit; i += 1) {
    const row = matrix[i] ?? [];
    const found: Partial<Record<ImportField, number>> = {};
    for (let c = 0; c < row.length; c += 1) {
      const field = HEADER_LOOKUP.get(normalizeHeader(cellText(row[c])));
      if (field && found[field] === undefined) found[field] = c;
    }
    // 表头锚点不能只认「账号」：账号列允许整列删掉（留空会按姓名 + 手机号生成），
    // 那时表里根本没有这一列。改成「认出姓名或账号之一，且至少还认出一列」，
    // 足以区分表头行与上方的标题 / 说明行，也不会把只有邮箱、手机号的一行当表头。
    // 注意用 !== undefined 而不是真值判断：这两列在第 0 列时下标是 0，真值判断会漏掉。
    const hasIdentity = found.nickname !== undefined || found.username !== undefined;
    if (hasIdentity && Object.keys(found).length >= 2) {
      headerIndex = i;
      columns = found;
      // 老模板里的密码 / 角色 / 状态列不生效，但要说清楚是哪几列。
      for (const cell of row) {
        const retired = RETIRED_LOOKUP.get(normalizeHeader(cellText(cell)));
        if (retired) ignoredColumns.add(retired);
      }
      break;
    }
  }

  if (headerIndex < 0) {
    throw new ApiError('没有找到「姓名」表头，请先下载模板再填写（账号列可以整列删除）');
  }

  const rows: ImportRawRow[] = [];
  for (let i = headerIndex + 1; i < matrix.length; i += 1) {
    const source = matrix[i] ?? [];
    // 导出文件末尾有一行 `#` 开头的溯源备注：它不是数据，跳过。
    if (cellText(source[0] ?? '').startsWith('#')) continue;
    const cells = {} as Record<ImportField, string>;
    let hasValue = false;
    for (const field of IMPORT_FIELDS) {
      const column = columns[field];
      const text = column === undefined ? '' : cellText(source[column]);
      cells[field] = text;
      if (text) hasValue = true;
    }
    if (!hasValue) continue; // 整行空白：不算数据行，也不算错误
    rows.push({ line: range.s.r + i + 1, cells });
  }

  if (rows.length === 0) throw new ApiError('表格里没有数据行');
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ApiError(`一次最多导入 ${MAX_IMPORT_ROWS} 行，请拆分文件后重试`);
  }
  return { rows, ignoredColumns: [...ignoredColumns] };
}

// --- ② 校验与冲突 ------------------------------------------------------------

function parseGender(text: string): Gender | null {
  if (!text) return null;
  const value = text.toLowerCase();
  if (['男', 'male', 'm', '1'].includes(value)) return 'male';
  if (['女', 'female', 'f', '2'].includes(value)) return 'female';
  if (['保密', '未知', 'unknown', '0', '-'].includes(value)) return 'unknown';
  return null;
}

/**
 * 表格里的金额。
 *
 * 认 `8500`、`8500.5`、`8,500.00`、`¥8500`、`￥8,500` 这几种写法，空 = 没填。
 * 返回 `null` = 留空、数字 = 有效、`undefined` = 格式不对（由调用方报错）。
 * 不在这里做四舍五入：小数超过两位一律当格式错误，静默改数比报错更糟。
 */
export function parseImportSalary(text: string): number | null | undefined {
  const raw = text.replace(/[¥￥,，\s]/g, '');
  if (!raw) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value > MAX_SALARY) return undefined;
  return value;
}

interface UserLookupRow extends RowDataPacket {
  id: number;
  username: string;
  nickname: string;
  email: string;
  mobile: string;
  department_id: number;
}

interface DepartmentLookupRow extends RowDataPacket {
  id: number;
  pid: number;
  name: string;
  status: number;
}

export interface PreparedImport {
  preview: ImportPreview;
  rows: PreparedImportRow[];
}

/**
 * 校验 + 冲突检查。这一层只读库，不写任何东西。
 *
 * 查询是「按需批量」：文件里出现的账号 / 邮箱 / 手机各查一次，
 * 而不是每行三次 —— 500 行就是 1500 次往返，慢到让人以为卡住了。
 */
export async function prepareUserImport(
  context: AdminContext,
  rawRows: readonly ImportRawRow[],
): Promise<PreparedImport> {
  const pool = getPool();
  // 账号可能来自「手填」，也可能是「姓名 + 手机号」生成的，冲突检查要连生成的一起查：
  // 只查文件里手填的那几个，生成出来的账号撞上库里已有账号就发现不了，
  // 等到写库时才炸 ER_DUP_ENTRY，或者更糟 —— 把别人的账号当成「已存在」去更新。
  const resolved = rawRows.map((row) => resolveImportUsername(row.cells));
  const usernames = [...new Set(resolved.map((item) => item.value).filter(Boolean))];
  const emails = [...new Set(rawRows.map((row) => row.cells.email).filter(Boolean))];
  const mobiles = [...new Set(rawRows.map((row) => row.cells.mobile).filter(Boolean))];

  const [departments, roleRows, userRows] = await Promise.all([
    pool.query<DepartmentLookupRow[]>(
      'SELECT `id`,`pid`,`name`,`status` FROM `department` ORDER BY `weigh` DESC, `id` ASC',
    ).then(([rows]) => rows),
    listRoleRows(),
    loadExistingUsers(pool, usernames, emails, mobiles),
  ]);

  const scope = await resolveDepartmentScope(context);
  const visibleDepartmentIds = scope.departmentIds
    ? new Set(scope.departmentIds)
    : new Set(departments.map((row) => Number(row.id)));
  const departmentByName = new Map<string, DepartmentLookupRow[]>();
  for (const row of departments) {
    const key = String(row.name ?? '').trim().toLowerCase();
    if (!key) continue;
    const list = departmentByName.get(key) ?? [];
    list.push(row);
    departmentByName.set(key, list);
  }
  const departmentById = new Map(departments.map((row) => [Number(row.id), row]));
  // 「技术部/前端组」这种带层级的写法也认：同名的子部门挂在不同的父部门下很常见。
  const departmentByPath = new Map<string, DepartmentLookupRow>();
  const pathOf = (id: number, depth = 0): string => {
    const row = departmentById.get(id);
    if (!row || depth > 8) return '';
    const parent = Number(row.pid) > 0 ? pathOf(Number(row.pid), depth + 1) : '';
    return parent ? `${parent}/${row.name}` : String(row.name);
  };
  for (const row of departments) {
    const path = pathOf(Number(row.id)).toLowerCase();
    if (path && !departmentByPath.has(path)) departmentByPath.set(path, row);
  }

  // 新建账号的默认角色：优先按 code 找「普通用户」，老库没有 code 时退回按名字找。
  // 找不到 / 被停用 / 超出操作人可分配范围，都在逐行校验里报出来，
  // 而不是悄悄建一批「没有任何角色」的账号 —— 那种账号登录进去会是一片空后台。
  const memberRole =
    roleRows.find((role) => String(role.code ?? '').trim().toLowerCase() === 'member') ??
    roleRows.find((role) => String(role.name ?? '').trim() === '普通用户');

  const byUsername = new Map<string, UserLookupRow>();
  const byEmail = new Map<string, UserLookupRow>();
  const byMobile = new Map<string, UserLookupRow>();
  for (const row of userRows) {
    if (row.username) byUsername.set(row.username.toLowerCase(), row);
    if (row.email) byEmail.set(row.email.toLowerCase(), row);
    if (row.mobile) byMobile.set(row.mobile, row);
  }

  const existingIds = [...new Set(userRows.map((row) => Number(row.id)))];
  const guards = await inspectExistingUsers(context, existingIds);

  const seenUsername = new Map<string, number>();
  const seenEmail = new Map<string, number>();
  const seenMobile = new Map<string, number>();

  const prepared: PreparedImportRow[] = [];

  for (const [index, raw] of rawRows.entries()) {
    const cells = raw.cells;
    const errors: string[] = [];
    const account = resolved[index] ?? { value: '', generated: false, error: '' };
    const username = account.value;
    const email = cells.email;
    const mobile = cells.mobile;

    if (!username) errors.push(account.error || '账号不能为空');
    else if (username.length < USERNAME_MIN || username.length > USERNAME_MAX) {
      errors.push(`账号长度需在 ${USERNAME_MIN}-${USERNAME_MAX} 个字符之间`);
    } else if (!USERNAME_PATTERN.test(username)) {
      errors.push('账号只能包含字母、数字、下划线和短横线');
    }

    const usernameKey = username.toLowerCase();
    const emailKey = email.toLowerCase();

    const ownerByUsername = usernameKey ? byUsername.get(usernameKey) : undefined;
    const ownerByEmail = emailKey ? byEmail.get(emailKey) : undefined;
    const ownerByMobile = mobile ? byMobile.get(mobile) : undefined;

    // 生成出来的账号撞上别人的账号：首字母和手机尾号都相同，但姓名不是同一个 ——
    // 这时候按「用户已存在 → 修改数据」去更新，等于把别人的资料改了。
    // 只拦「姓名对不上」的情况：姓名一致就是同一个人重复导入，按策略走即可。
    if (
      account.generated &&
      ownerByUsername &&
      String(ownerByUsername.nickname ?? '').trim() !== cells.nickname.trim()
    ) {
      errors.push(
        `自动生成的账号 ${username} 已被「${String(ownerByUsername.nickname ?? '').trim() || '其他用户'}」占用，请手动填写账号`,
      );
    }

    // 文件内重复：Excel 里复制粘贴很容易带出两行一样的账号，
    // 早点拦住比写库时报 ER_DUP_ENTRY 更好解释。
    const duplicateReasons: string[] = [];
    if (usernameKey) {
      const seen = seenUsername.get(usernameKey);
      if (seen) {
        // 生成出来的账号撞车，说明这两个人姓名首字母和手机尾号都一样：
        // 提示里点明「是生成的」，否则操作人翻遍表格也找不到自己在哪写了重复账号。
        duplicateReasons.push(
          account.generated
            ? `自动生成的账号 ${username} 与第 ${seen} 行重复，请手动填写其中一行的账号`
            : `账号与第 ${seen} 行重复`,
        );
      } else seenUsername.set(usernameKey, raw.line);
    }
    if (emailKey) {
      const seen = seenEmail.get(emailKey);
      if (seen) duplicateReasons.push(`邮箱与第 ${seen} 行重复`);
      else seenEmail.set(emailKey, raw.line);
    }
    if (mobile) {
      const seen = seenMobile.get(mobile);
      if (seen) duplicateReasons.push(`手机号与第 ${seen} 行重复`);
      else seenMobile.set(mobile, raw.line);
    }
    errors.push(...duplicateReasons);

    if (email && (!EMAIL_PATTERN.test(email) || email.length > 100)) {
      errors.push('邮箱格式不正确');
    }
    if (mobile && !MOBILE_PATTERN.test(mobile)) {
      errors.push('手机号格式不正确');
    }

    const nickname = cells.nickname.slice(0, 50);
    if (cells.nickname.length > 50) errors.push('姓名不能超过 50 个字符');

    const position = cells.position.slice(0, 50);
    if (cells.position.length > 50) errors.push('职位不能超过 50 个字符');

    // 工资列：空 = 这次不改（与银行字段一致），填了才覆盖。
    const attendanceSalary = parseImportSalary(cells.attendanceSalary);
    if (attendanceSalary === undefined) {
      errors.push('考勤工资格式不正确（可填 8500、8500.5、8,500.00，最多两位小数）');
    }
    const actualSalary = parseImportSalary(cells.actualSalary);
    if (actualSalary === undefined) {
      errors.push('实际工资格式不正确（可填 8500、8500.5、8,500.00，最多两位小数）');
    }

    // 身份证号：钉钉考勤按「姓名 + 身份证号」认人，这一列填错整批人都打不上卡。
    const idCard = cells.idCard.trim().toUpperCase();
    if (idCard && !ID_CARD_PATTERN.test(idCard)) errors.push('身份证号格式不正确（18 位）');

    const bankName = cells.bankName.slice(0, 100);
    if (cells.bankName.length > 100) errors.push('开户行名称不能超过 100 个字符');
    const bankAccount = cells.bankAccount.slice(0, 50);
    if (cells.bankAccount.length > 50) errors.push('工资银行账号不能超过 50 个字符');
    // 从系统里导出的文件是脱敏值，不能再导回去覆盖真实账号。
    if (bankAccount.includes('*')) errors.push('工资银行账号不能包含掩码字符，请填写完整账号');
    const bankCode = cells.bankCode.slice(0, 20);
    if (cells.bankCode.length > 20) errors.push('银行行号不能超过 20 个字符');
    if (bankCode.includes('*')) errors.push('银行行号不能包含掩码字符，请填写完整行号');

    const gender = parseGender(cells.gender);
    if (gender === null && cells.gender) errors.push('性别只能填男 / 女 / 保密');

    const existingId = ownerByUsername ? Number(ownerByUsername.id) : 0;

    // 项目：新建时留空落到操作人自己的项目（超管允许「未分配」）；
    // 更新时不写这一列就保持原项目 —— 否则「只想补个手机号」会把人挪到操作人的项目里。
    let departmentId = 0;
    let departmentName = '';
    if (!cells.department) {
      if (existingId > 0) {
        departmentId = Number(ownerByUsername?.department_id ?? 0) || 0;
      } else if (scope.departmentIds === null) {
        departmentId = 0;
      } else {
        departmentId = Number(context.admin.department_id ?? 0) || 0;
        if (departmentId === 0) errors.push('请填写项目');
      }
    } else {
      const key = cells.department.trim().toLowerCase().replace(/\\/g, '/');
      const byPath = departmentByPath.get(key);
      const candidates = byPath ? [byPath] : (departmentByName.get(key.split('/').pop() ?? key) ?? []);
      const target =
        candidates.find((row) => Number(row.status) === 1 && visibleDepartmentIds.has(Number(row.id))) ??
        candidates.find((row) => visibleDepartmentIds.has(Number(row.id)));
      if (candidates.length === 0) errors.push(`项目不存在：${cells.department}`);
      else if (!target) errors.push(`只能导入到本项目及下级项目：${cells.department}`);
      else if (Number(target.status) !== 1) errors.push(`项目已停用：${cells.department}`);
      else departmentId = Number(target.id);
    }
    if (departmentId > 0) {
      departmentName = departmentById.get(departmentId)?.name ?? String(departmentId);
    }
    // 有项目就顺手确认它还在可见范围里：留空落到自己项目时也走这条。
    if (departmentId > 0 && !isDepartmentVisible(scope, departmentId)) {
      errors.push('只能导入到本项目及下级项目');
    }

    // 角色：新建账号一律「普通用户」（最小权限）；更新已有账号时**不动它的角色**。
    // 导入是补人事资料，不是授权动作 —— 一张 Excel 不该能把管理员降成普通用户，
    // 也不该能把普通用户悄悄提成管理员。
    let roleId = 0;
    if (existingId === 0) {
      if (!memberRole) errors.push('系统里找不到「普通用户」角色，请联系管理员');
      else if (Number(memberRole.status) !== 1) errors.push('「普通用户」角色已停用，请先启用后再导入');
      // 这里判的是「能不能把角色挂到人身上」，不是「能不能管这个角色」：
      // 最小角色是下界，部门管理员缺个仪表盘节点也该能开号（见 canAssignRole）。
      else if (!canAssignRole(context, memberRole)) errors.push('没有分配「普通用户」角色的权限');
      else roleId = Number(memberRole.id);
    }

    // 已存在账号的修改权限：看不见 / 动不了 / 是自己，都不允许通过导入改。
    if (existingId > 0) {
      const guard = guards.get(existingId);
      if (!guard) errors.push('目标账号已不存在，请刷新后重试');
      else if (guard.self) errors.push('不能通过导入修改自己的账号');
      else if (!guard.visible) errors.push('只能导入到本项目及下级项目');
      else if (!guard.operable) errors.push('无权修改该账号（对方权限不低于你）');
    }

    prepared.push({
      line: raw.line,
      username,
      nickname,
      idCard,
      position,
      attendanceSalary: attendanceSalary ?? null,
      actualSalary: actualSalary ?? null,
      bankName,
      bankAccount,
      bankCode,
      email,
      mobile,
      gender: gender ?? 'unknown',
      departmentId,
      departmentName,
      roleId,
      errors,
      existingId,
      existingEmailId: ownerByEmail ? Number(ownerByEmail.id) : 0,
      existingMobileId: ownerByMobile ? Number(ownerByMobile.id) : 0,
    });
  }

  return { preview: toPreview(prepared), rows: prepared };
}

function toPreview(rows: readonly PreparedImportRow[]): ImportPreview {
  const summary: ImportPreviewSummary = {
    total: rows.length,
    create: 0,
    username: 0,
    email: 0,
    mobile: 0,
    error: 0,
  };

  const preview: ImportPreviewRow[] = [];
  for (const row of rows) {
    const emailConflict = row.existingEmailId > 0 && row.existingEmailId !== row.existingId;
    const mobileConflict = row.existingMobileId > 0 && row.existingMobileId !== row.existingId;
    const usernameConflict = row.existingId > 0;

    // 汇总只做「分类计数」，四类相加必须等于总行数，否则一排 chip 加不出「共 N 行」，
    // 看的人会怀疑是不是算错了。有阻断性错误的行只会被跳过，归「异常」，
    // 不再同时记进「账号已存在 / 邮箱已存在 / 手机已存在」——那些策略对它不起作用。
    if (row.errors.length > 0) {
      summary.error += 1;
    } else {
      if (usernameConflict) summary.username += 1;
      if (emailConflict) summary.email += 1;
      if (mobileConflict) summary.mobile += 1;
      if (!usernameConflict && !emailConflict && !mobileConflict) summary.create += 1;
    }

    if (preview.length >= PREVIEW_LIMIT) continue;
    preview.push({
      line: row.line,
      username: row.username,
      nickname: row.nickname,
      // 预览也会被人截图 / 投屏：身份证号同样只给脱敏值。
      idCard: maskIdCard(row.idCard),
      position: row.position,
      attendanceSalary: row.attendanceSalary,
      actualSalary: row.actualSalary,
      bankName: row.bankName,
      // 预览也会被人截图 / 投屏：账号与行号脱敏后再回前端。
      bankAccount: maskBankAccount(row.bankAccount),
      bankCode: maskBankCode(row.bankCode),
      email: row.email,
      mobile: row.mobile,
      gender: row.gender,
      departmentName: row.departmentName,
      conflicts: { username: usernameConflict, email: emailConflict, mobile: mobileConflict },
      errors: row.errors,
    });
  }

  return { total: rows.length, summary, rows: preview, truncated: Math.max(0, rows.length - PREVIEW_LIMIT) };
}

/**
 * 三张「按列查一次」的查询。
 *
 * 分开查而不是一条 OR：任一列都可能为空数组，拼在一起还要处理 `IN ()` 的语法问题，
 * 分开写既不会出错，也更容易看出每一列的命中来源。
 */
async function loadExistingUsers(
  pool: Pool,
  usernames: readonly string[],
  emails: readonly string[],
  mobiles: readonly string[],
): Promise<UserLookupRow[]> {
  const select = `SELECT \`id\`,\`username\`,\`nickname\`,\`email\`,\`mobile\`,${primaryDepartmentSql()} AS \`department_id\` FROM \`user\` WHERE `;
  const tasks: Array<Promise<void>> = [];
  const merged = new Map<number, UserLookupRow>();

  const collect = (sql: string, params: unknown[]): Promise<void> =>
    pool.query<UserLookupRow[]>(sql, params).then(([rows]) => {
      for (const row of rows) merged.set(Number(row.id), row);
    });

  if (usernames.length > 0) tasks.push(collect(`${select}\`username\` IN (?)`, [usernames]));
  if (emails.length > 0) tasks.push(collect(`${select}\`email\` IN (?)`, [emails]));
  if (mobiles.length > 0) tasks.push(collect(`${select}\`mobile\` IN (?)`, [mobiles]));

  await Promise.all(tasks);
  return [...merged.values()];
}

interface ImportGuard {
  departmentId: number;
  visible: boolean;
  operable: boolean;
  self: boolean;
}

/**
 * 已有账号「能不能通过导入被修改」。
 *
 * 判据与单条编辑完全一致（部门范围 + 权限不低于自己），只是这里不抛错 ——
 * 导入需要的是「这一行有问题」而不是「整批请求失败」。
 */
async function inspectExistingUsers(
  context: AdminContext,
  ids: readonly number[],
): Promise<Map<number, ImportGuard>> {
  const map = new Map<number, ImportGuard>();
  if (ids.length === 0) return map;

  const inspected = await inspectUsersForImport(context, ids);
  for (const [id, guard] of inspected) map.set(id, guard);
  return map;
}

// --- ③ 写库 ------------------------------------------------------------------

/** 内部信号：命中「停止导入」策略。用异常是为了从循环里直接跳出并统一回滚。 */
class ImportAbort extends Error {
  constructor(
    readonly line: number,
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'ImportAbort';
  }
}

function emptyOutcome(): ImportOutcome {
  return {
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    aborted: false,
    abortedLine: 0,
    abortedReason: '',
    failures: [],
  };
}

async function insertRoles(
  connection: PoolConnection,
  userId: number,
  roleIds: readonly number[],
): Promise<void> {
  if (roleIds.length === 0) return;
  await connection.query('INSERT INTO `user_role` (`user_id`,`role_id`) VALUES ?', [
    roleIds.map((id) => [userId, id]),
  ]);
}

/**
 * 按策略落库。
 *
 * 初始口令只有一个值（全批统一），所以只哈希一次 —— scrypt 一次几十毫秒，
 * 500 行逐行哈希会让「点一下开始导入」变成两分钟的黑屏。
 */
export async function applyUserImport(
  rows: readonly PreparedImportRow[],
  strategies: UserImportStrategies,
): Promise<ImportOutcome> {
  const outcome = emptyOutcome();

  const password = resolveImportDefaultPassword();
  const passwordHash = rows.some((row) => row.existingId === 0) ? await hashPassword(password) : '';

  const pool = getPool();
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    for (const row of rows) {
      if (row.errors.length > 0) {
        outcome.failed += 1;
        outcome.failures.push({ line: row.line, reason: row.errors.join('；') });
        continue;
      }

      // 邮箱 / 手机被别人占用（不是这一行要更新的那个账号）：
      // 这是「换人」而不是「改自己」，只能跳过或整体停止。
      if (row.existingEmailId > 0 && row.existingEmailId !== row.existingId) {
        if (strategies.onEmail === 'abort') throw new ImportAbort(row.line, '邮箱已存在');
        outcome.skipped += 1;
        continue;
      }
      if (row.existingMobileId > 0 && row.existingMobileId !== row.existingId) {
        if (strategies.onMobile === 'abort') throw new ImportAbort(row.line, '手机已存在');
        outcome.skipped += 1;
        continue;
      }

      if (row.existingId > 0) {
        if (strategies.onUsername === 'abort') throw new ImportAbort(row.line, '用户已存在');
        if (strategies.onUsername === 'skip') {
          outcome.skipped += 1;
          continue;
        }
        await updateImportedUser(connection, row);
        outcome.updated += 1;
        continue;
      }

      await createImportedUser(connection, row, passwordHash);
      outcome.created += 1;
    }

    await connection.commit();
    return outcome;
  } catch (error) {
    await connection.rollback();
    if (error instanceof ImportAbort) {
      // 回滚之后计数已经没有意义：明确告诉调用方「一条都没写」。
      return {
        ...emptyOutcome(),
        aborted: true,
        abortedLine: error.line,
        abortedReason: error.reason,
      };
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function createImportedUser(
  connection: PoolConnection,
  row: PreparedImportRow,
  passwordHash: string,
): Promise<void> {
  const ts = nowSeconds();
  const [result] = await connection.query<ResultSetHeader>(
    // 新建账号一律启用，并且**必须首次登录改密**：
    // 统一初始口令是全批共享的「公开秘密」，不改掉就等于没有密码。
    'INSERT INTO `user` (`username`,`nickname`,`position`,`attendance_salary`,`actual_salary`,`bank_name`,`bank_account`,`bank_code`,`email`,`mobile`,`id_card`,`motto`,`gender`,`password`,`must_change_password`,`status`,`create_time`,`update_time`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      row.username,
      row.nickname || row.username,
      row.position,
      row.attendanceSalary,
      row.actualSalary,
      // 导入和单条新增走同一套加密：涉密资料不存在「批量进来就明文」的口子。
      encryptSecret(row.bankName, SECRET_FIELDS.bankName),
      encryptSecret(row.bankAccount, SECRET_FIELDS.bankAccount),
      encryptSecret(row.bankCode, SECRET_FIELDS.bankCode),
      row.email,
      row.mobile,
      encryptSecret(row.idCard, SECRET_FIELDS.idCard),
      '',
      row.gender,
      passwordHash,
      1,
      'enable',
      ts,
      ts,
    ],
  );
  // 项目写映射表（第一个是主项目）：列已经删了，只写列会让这个人任何项目下都查不到。
  await syncUserDepartments(connection, result.insertId, [row.departmentId]);
  if (row.roleId > 0) await insertRoles(connection, result.insertId, [row.roleId]);
}

/**
 * 更新已有账号。
 *
 * 只写「人事资料」：项目、姓名、职位、联系方式、性别、银行三件、身份证号。
 * 密码、状态、角色一律不碰 —— 它们是账号的生命周期与授权，
 * 归「重置密码 / 启用停用 / 分配角色」三个有独立审计的动作管。
 * 表格里没填的列也不覆盖：整列留空说明这次不想改，而不是想清空。
 */
async function updateImportedUser(
  connection: PoolConnection,
  row: PreparedImportRow,
): Promise<void> {
  const params: unknown[] = [
    row.nickname || row.username,
    row.position,
    row.email,
    row.mobile,
    row.gender,
  ];
  let sql = 'UPDATE `user` SET `nickname`=?,`position`=?,`email`=?,`mobile`=?,`gender`=?';

  // 工资列同理：整列留空说明这次不想动工资，不能顺手把已定的数抹成 NULL。
  if (row.attendanceSalary !== null) {
    sql += ',`attendance_salary`=?';
    params.push(row.attendanceSalary);
  }
  if (row.actualSalary !== null) {
    sql += ',`actual_salary`=?';
    params.push(row.actualSalary);
  }

  // 导入表的银行列可能整列为空：此时保留库里已有资料，
  // 不能因为「这次只想补个手机号」就把工资卡信息清空。
  if (row.bankName || row.bankAccount || row.bankCode) {
    sql += ',`bank_name`=?,`bank_account`=?,`bank_code`=?';
    params.push(
      encryptSecret(row.bankName, SECRET_FIELDS.bankName),
      encryptSecret(row.bankAccount, SECRET_FIELDS.bankAccount),
      encryptSecret(row.bankCode, SECRET_FIELDS.bankCode),
    );
  }

  if (row.idCard) {
    sql += ',`id_card`=?';
    params.push(encryptSecret(row.idCard, SECRET_FIELDS.idCard));
  }

  sql += ',`update_time`=? WHERE `id`=?';
  params.push(nowSeconds(), row.existingId);

  await connection.query(sql, params);

  // 表里填了项目才动归属：留空表示「这次不改」，和上面各列的语义一致。
  // 填了就按表里的项目走 —— 与列时代「覆盖主项目」的行为保持一致，
  // 只是现在写进映射表，并且保留他原有的其它项目归属。
  if (row.departmentId > 0) {
    await insertUserDepartments(connection, row.existingId, [row.departmentId]);
    await setPrimaryDepartment(connection, row.existingId, row.departmentId);
  }
}

// --- 模板与导出 --------------------------------------------------------------

const pad = (value: number): string => String(value).padStart(2, '0');

export function formatSeconds(seconds: number | undefined | null): string {
  if (!seconds) return '';
  const date = new Date(Number(seconds) * 1000);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function writeWorkbook(workbook: XLSX.WorkBook): Buffer {
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

/**
 * 下载模板：一张数据表 + 一张填写说明。
 *
 * 模板里没有密码 / 角色 / 状态三列（见 `IMPORT_FIELDS` 的注释），
 * 所以说明页必须把「这三样由系统怎么定」写清楚，否则填表的人会自己加一列，
 * 然后疑惑「为什么我加了角色列却没生效」。
 */
export function buildUserImportTemplate(): Buffer {
  const header = IMPORT_FIELDS.map((field) => COLUMN_TITLES[field]);
  const sample = [
    'zhangsan',
    '张三',
    '110101199003071234',
    '工程师',
    8500,
    8200,
    '中国工商银行XX支行',
    '6222021234567890123',
    '102100099996',
    'zhangsan@example.com',
    '13800138000',
    '男',
    '技术部',
  ];

  const dataSheet = XLSX.utils.aoa_to_sheet([header, sample]);
  dataSheet['!cols'] = [
    { wch: 16 },
    { wch: 14 },
    { wch: 22 },
    { wch: 14 },
    { wch: 12 },
    { wch: 12 },
    { wch: 24 },
    { wch: 24 },
    { wch: 18 },
    { wch: 26 },
    { wch: 16 },
    { wch: 8 },
    { wch: 16 },
  ];

  const guideSheet = XLSX.utils.aoa_to_sheet([
    ['字段', '是否必填', '填写说明'],
    ['账号', '选填', '3-20 位字母、数字、下划线或短横线，不能与已有账号重复；留空时按「姓名拼音首字母 + 手机号后 4 位」自动生成（如 hjc1234），所以留空必须填好姓名和手机号。不需要手填账号时，这一列可以整列删除'],
    ['姓名', '选填', '留空时与账号相同，最多 50 个字符；钉钉考勤按「姓名 + 身份证号」匹配，建议填真名'],
    ['身份证号', '选填', '18 位，最后一位可为 X；填了才能被钉钉考勤导入匹配到。系统内加密存储，界面只显示脱敏值'],
    ['职位', '选填', '最多 50 个字符，如 工程师 / 项目经理'],
    ['考勤工资', '选填', '按考勤核算的工资金额（元），最多两位小数；可填 8500 / 8500.5 / 8,500.00。留空表示这次不改，不会清掉已有金额'],
    ['实际工资', '选填', '实际发放的工资金额（元），规则同考勤工资'],
    ['开户行名称', '选填', '最多 100 个字符，填工资卡的开户支行全称'],
    ['工资银行账号', '选填', '最多 50 个字符，填银行卡号，导入时按文本原样保存'],
    ['银行行号', '选填', '最多 20 个字符，填开户行的联行号 / CNAPS 码'],
    ['邮箱', '选填', '不能与其他账号重复'],
    ['手机号', '选填', '5-20 位数字，可含 + - ( ) 和空格'],
    ['性别', '选填', '男 / 女 / 保密，留空按保密处理'],
    ['项目', '选填', '填写项目名称（含上级时用 / 分隔，如 技术中心/前端组）；新建时留空则使用你自己的项目，更新已有账号时留空表示不改'],
    ['密码', '不需要', '模板里没有这一列：新账号统一使用系统初始密码，首次登录必须修改'],
    ['角色', '不需要', '新账号一律分配「普通用户」；需要更多权限请导入后在「分配角色」里调整'],
    ['状态', '不需要', '新账号一律启用；停用请在账号列表里操作'],
  ]);
  guideSheet['!cols'] = [{ wch: 14 }, { wch: 10 }, { wch: 82 }];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, dataSheet, '用户数据');
  XLSX.utils.book_append_sheet(workbook, guideSheet, '填写说明');
  return writeWorkbook(workbook);
}


const GENDER_TEXT: Record<Gender, string> = { unknown: '保密', male: '男', female: '女' };

/**
 * 导出文件。
 *
 * 列的顺序与模板（除密码列外）一致，但**不含密码** —— 导出的是资料，
 * 哈希串放进去对谁都没用，明文更不可能有。后面几列是只读的运营信息，
 * 再导入时会被忽略（解析只认模板表头）。
 */
/** 导出文件里记录的溯源信息，用来把「这份文件是谁导的」钉在文件里。 */
export interface UserExportMeta {
  /** 导出人账号 */
  operator: string;
  /** 导出时间（已格式化） */
  exportedAt: string;
  /** 追踪号：与操作日志里的 trace_id 对得上 */
  traceId: string;
}

/**
 * 导出文件。
 *
 * 除了脱敏，还做两件事让「拷走一份」变得可追溯：
 *   · 工作簿属性里写明导出人和追踪号（Excel「文件 → 信息」可见）；
 *   · 表格末尾追加一行 `#` 开头的备注，打印或截图都会带上它。
 * 解析导入时会跳过 `#` 开头的行，所以这一行不会把文件弄成导不回去的格式。
 */
export function buildUserExportFile(
  rows: readonly UserExportRow[],
  meta?: UserExportMeta,
): Buffer {
  const header = [
    '账号',
    '姓名',
    '职位',
    '考勤工资',
    '实际工资',
    '开户行名称',
    '工资银行账号',
    '银行行号',
    '邮箱',
    '手机号',
    '性别',
    '项目',
    '角色',
    '状态',
    '注册时间',
    '最近登录',
    '最近登录 IP',
  ];
  const body = rows.map((row) => [
    row.username,
    row.nickname,
    row.position,
    // 没定薪就留空：写成 0 会让人以为「这个人工资是 0」。
    row.attendanceSalary ?? '',
    row.actualSalary ?? '',
    row.bankName,
    // 最后一道闸：即使调用方传了明文，导出文件里也只落脱敏值。
    maskBankAccount(row.bankAccount),
    maskBankCode(row.bankCode),
    row.email,
    row.mobile,
    GENDER_TEXT[row.gender] ?? '保密',
    row.departmentName,
    row.roleNames,
    row.status === 'disable' ? '停用' : '启用',
    formatSeconds(row.createTime),
    formatSeconds(row.lastLoginTime),
    row.lastLoginIp,
  ]);

  const sheet = XLSX.utils.aoa_to_sheet([
    header,
    ...body,
    ...(meta
      ? [
          [],
          [
            `# 本文件由 ${meta.operator} 于 ${meta.exportedAt} 导出（追踪号 ${meta.traceId}）。` +
              '含脱敏数据，仅限内部使用，禁止外传、转发或转存至个人设备。',
          ],
        ]
      : []),
  ]);
  sheet['!cols'] = [
    { wch: 16 },
    { wch: 14 },
    { wch: 14 },
    { wch: 12 },
    { wch: 12 },
    { wch: 24 },
    { wch: 24 },
    { wch: 18 },
    { wch: 26 },
    { wch: 16 },
    { wch: 8 },
    { wch: 16 },
    { wch: 20 },
    { wch: 10 },
    { wch: 20 },
    { wch: 20 },
    { wch: 16 },
  ];

  const workbook = XLSX.utils.book_new();
  if (meta) {
    workbook.Props = {
      Title: '用户数据导出',
      Subject: '含脱敏涉密资料，仅限内部使用',
      Author: meta.operator,
      Comments: `导出时间 ${meta.exportedAt}；追踪号 ${meta.traceId}；禁止外传。`,
      LastAuthor: meta.operator,
      CreatedDate: new Date(),
    };
  }
  XLSX.utils.book_append_sheet(workbook, sheet, '用户数据');
  return writeWorkbook(workbook);
}

/** 文件名带日期：同一天导两次也能区分开，不用在文件名里塞随机串。 */
export function timestampedFileName(prefix: string): string {
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `${prefix}-${stamp}.xlsx`;
}
