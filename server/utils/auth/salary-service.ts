/**
 * 工资表：列表与导出。
 *
 * 金额来自 `user` 表上的 `attendance_salary` / `actual_salary` 两个字段（在工资页的
 * 「工资设置」里维护，导入账号时也能带进来）；**工时来自 `attendance_day`**，
 * 按当前判定规则实时折算，所以工资表里的工时和考勤日历永远是同一个数。
 *
 * 考勤工时 = 当月工时 ÷ 当月的标准日工时（上午段 + 下午段），也就是「工日」；
 * 考勤最终工资 = 考勤工时 × 考勤日工资。
 * 考勤工资是**日**薪（见 schema 注释），所以先折成工日再乘，不能拿小时直接乘。
 *
 * 数据范围直接复用账号列表那套判据（`buildUserListConditions`）：
 * 非超管只能看到自己管辖项目里的人，前端传的部门筛选只能在这个范围内再收窄。
 * 工资是最敏感的一列，这条不能在前端「顺手过滤一下」了事。
 */
import type { RowDataPacket } from 'mysql2/promise';
import * as XLSX from 'xlsx';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import {
  judgeAttendanceDay,
  resolveDayHours,
  settingsForMonth,
} from '../../../app/utils/attendance';
import type { AttendanceRuleSettings } from '../../../app/utils/attendance';
import { parseAttendanceSettings, standardDayHoursOf } from './attendance-rule-settings';
import { decryptSecretSafe } from '../security/secret-crypto';
import { loadDepartmentTree, topDepartmentId } from './department-scope';
import { loadPaidDepartments } from './salary-payout';
import type { AdminContext } from './rbac';
import {
  MAX_EXPORT_ROWS,
  SECRET_FIELDS,
  assertUsersInScope,
  buildUserListConditions,
  loadUserDepartments,
  normalizeSalary,
  toSalaryAmount,
  type UserListQuery,
} from './user-service';
import { primaryDepartmentSql } from './user-department';

/** 定薪状态：空 = 不限，set = 至少填了一个工资，unset = 两个都没填 */
export type SalaryState = '' | 'set' | 'unset';

export interface SalaryListQuery {
  page: number;
  limit: number;
  keyword: string;
  /** 部门 id（含子部门），0 = 不限 */
  departmentId: number;
  state: SalaryState;
  /** 工资月份 YYYY-MM：工时按这个月统计，默认当月 */
  month: string;
  /** 判定规则：从页面本地偏好传上来，决定每天的工时怎么算 */
  settings: AttendanceRuleSettings;
}

/** 月工资的口径：工时来自考勤、工资来自 user 表。 */
export interface SalaryMonthContext {
  month: string;
  settings: AttendanceRuleSettings;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 服务器本地时区的当前月份；没传 month 时用它。 */
function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`;
}

/** 默认每页条数：前端本地偏好被清掉时用它。 */
export const DEFAULT_PAGE_LIMIT = 10;
/** 手工输入的每页条数上限：再大就用 -1（不分页），别让单次请求拉太多行。 */
export const MAX_PAGE_LIMIT = 500;
/** 不分页哨兵：前端每页条数填 -1 时一次取完，仍受导出上限保护。 */
export const NO_PAGINATION_LIMIT = -1;

/**
 * 每页条数归一：与前端 `normalizePageSize` 同一套规则。
 *
 * 负数一律当「不分页」（-1 是约定值，手滑成 -5 也不该当 5 条）；
 * 0 / 脏值 / 超大值夹到合法区间，避免负 OFFSET 或一次拉整个库。
 */
function normalizePageLimit(value: unknown): number {
  if (value === null || value === undefined || value === '') return DEFAULT_PAGE_LIMIT;
  const size = Math.round(Number(value));
  if (!Number.isFinite(size)) return DEFAULT_PAGE_LIMIT;
  if (size < 0) return NO_PAGINATION_LIMIT;
  return Math.min(MAX_PAGE_LIMIT, Math.max(1, size));
}

/**
 * 导出分页选项。列表永远不分页，这一组只作用于导出的 xlsx：
 * 按 pageSize 分一段；勾了小计就在每段后插一行，否则插打印分页符。
 */
export interface SalaryExportPaging {
  /** 每段条数；-1 = 不分段 */
  pageSize: number;
  summaryEnabled: boolean;
  summaryFields: SalarySummaryField[];
  /** 系统默认格式没有真正的打印分页符：用它写一行可见的「第 N 页」分隔标记 */
  pageBreakLabel?: string;
}

/** 服务端小计口径与页面共用同一套字段与求和规则，避免两处算出不同的数。 */
export type SalarySummaryField =
  | 'attendanceSalary'
  | 'actualSalary'
  | 'deductionSalary'
  | 'monthDays'
  | 'finalSalary'
  | 'actualFinalSalary'
  | 'diff';

const EXPORT_SUMMARY_FIELDS: readonly SalarySummaryField[] = [
  'attendanceSalary',
  'actualSalary',
  'deductionSalary',
  'monthDays',
  'finalSalary',
  'actualFinalSalary',
  'diff',
];

/** 解析导出分页参数：脏值一律退化成「不分段 + 不勾小计」，不让导出失败。 */
export function normalizeSalaryExportPaging(raw: Record<string, unknown>): SalaryExportPaging {
  const pageSize = normalizePageLimit(raw.pageSize ?? NO_PAGINATION_LIMIT);
  let fields: SalarySummaryField[] = [];
  if (typeof raw.summaryFields === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw.summaryFields);
      if (Array.isArray(parsed)) {
        fields = EXPORT_SUMMARY_FIELDS.filter((field) => parsed.includes(field));
      }
    } catch {
      fields = [];
    }
  }
  return {
    pageSize,
    summaryEnabled: raw.summaryEnabled === true || raw.summaryEnabled === 'true',
    summaryFields: fields,
  };
}

/**
 * 查询参数归一：非法值一律退回默认，不抛错。
 *
 * 列表接口是「随便点一下都会打」的接口，参数脏了应该退化成「不筛选」，
 * 而不是弹一个 400 让页面白屏。
 */
export function normalizeSalaryQuery(raw: unknown): SalaryListQuery {
  const value = (raw ?? {}) as Record<string, unknown>;
  const page = Math.max(1, Number(value.page ?? 1) || 1);
  const limit = normalizePageLimit(value.limit);
  const keyword = typeof value.keyword === 'string' ? value.keyword.trim() : '';
  const departmentId = Math.max(0, Number(value.departmentId ?? 0) || 0);
  const state: SalaryState =
    value.state === 'set' || value.state === 'unset' ? value.state : '';
  const month =
    typeof value.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value.month.trim())
      ? value.month.trim()
      : currentMonth();
  return { page, limit, keyword, departmentId, state, month, settings: parseAttendanceSettings(value.settings) };
}

export interface SalaryRow {
  id: number;
  nickname: string;
  /** 全部项目名称，按展示顺序拼接；未分配 = 空串 */
  departmentName: string;
  position: string;
  /** 考勤工资（元/日），未定薪 = null（与 0 元区分） */
  attendanceSalary: number | null;
  /** 实际工资（元/日），未定薪 = null（列表不展示，工资设置弹窗用） */
  actualSalary: number | null;
  /** 扣除工资（元/月，固定），未填 = null；从考勤最终工资里扣 */
  deductionSalary: number | null;
  /** 当月考勤工时（小时，含加班）；没有考勤记录 = 0。列表不展示，金额按它算 */
  monthHours: number;
  /** 当月考勤工时（天）= 小时 ÷ 当月标准日工时；列表与导出展示这一列 */
  monthDays: number;
  /** 当月考勤最终工资（元）= 考勤工时（天）× 考勤日工资；考勤工资没填 = null */
  finalSalary: number | null;
  /** 当月实际最终工资（元）= 考勤工时（天）× 实际日工资；实际工资没填 = null */
  actualFinalSalary: number | null;
  /**
   * 差价（元）= (实际日工资 − 考勤日工资) × 考勤工时（天）；
   * 两个日薪缺一个就是 null —— 算出来的「差价」没有意义。
   */
  diff: number | null;
  /** 当月工资是否已发放：看本人所属项目（顶级部门）在 `salary_payout` 里有没有记录 */
  paid: boolean;
  /** 离职日期 YYYY-MM-DD；空串 = 在职。列表据此把整行标红 */
  resignDate: string;
  /** enable / disable */
  status: string;
}

interface SalaryDbRow extends RowDataPacket {
  id: number;
  username: string;
  nickname: string;
  department_id: number | null;
  position: string | null;
  attendance_salary: string | number | null;
  actual_salary: string | number | null;
  deduction_salary: string | number | null;
  resign_date: string | null;
  status: string;
}

/** 工资表的筛选面比账号列表窄，其余维度一律「不限」交给公共构造器。 */
export function toUserListQuery(query: SalaryListQuery): UserListQuery {
  return {
    page: query.page,
    limit: query.limit,
    keyword: query.keyword,
    status: '',
    gender: '',
    departmentId: query.departmentId,
    roleId: 0,
    excludeRoleId: 0,
    excludeSelf: false,
  };
}

/** 项目的展示名：主项目在前，额外归属接在后面，去重后用顿号连起来。 */
export function joinDepartmentNames(
  primaryId: number,
  extraIds: number[],
  names: Map<number, string>,
): string {
  return [...new Set([primaryId, ...extraIds])]
    .filter((id) => id > 0)
    .map((id) => names.get(id))
    .filter((name): name is string => Boolean(name))
    .join('、');
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 考勤工时（天）= 小时 ÷ 当月标准日工时（上午段 + 下午段）。
 *
 * 先折成天再算钱，是因为工资是日薪：7 小时 55 分除以 9 小时出的不是整数，
 * 但「这个月上了几天班」本身就该按天看。设置被改坏（0 / 负数）时退回 0，
 * 不能除出 Infinity 让整列变成天文数字。
 */
export function computeMonthDays(hours: number, standardDayHours: number): number {
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  if (!Number.isFinite(standardDayHours) || standardDayHours <= 0) return 0;
  return round2(hours / standardDayHours);
}

/**
 * 考勤最终工资 = 考勤工时（天）× 考勤日工资 − 扣除工资（元/月，固定）。
 *
 * 日工资没填时返回 null（不是 0）：没定薪和「这个月挣了 0 元」是两件事，
 * 页面上一个显示「—」、一个显示「¥0.00」。
 *
 * 扣除工资是每月固定扣的一笔，与出勤天数无关，所以直接从算出来的工资里减；
 * 当月工资不够扣时按 0 计 —— 工资不会倒找钱，扣超的部分不结转到下个月。
 * 不含扣除的原值另有 `computeGrossFinalSalary`，导出模板与对照都用它。
 */
export function computeFinalSalary(
  days: number,
  dailyWage: number | null,
  deduction: number | null = null,
): number | null {
  const gross = computeGrossFinalSalary(days, dailyWage);
  if (gross === null) return null;
  const cut = Number.isFinite(deduction) ? (deduction ?? 0) : 0;
  return round2(Math.max(0, gross - cut));
}

/** 未扣工资的考勤最终工资 = 工时（天）× 日工资；没定薪 = null。 */
export function computeGrossFinalSalary(days: number, dailyWage: number | null): number | null {
  if (dailyWage === null || dailyWage === undefined) return null;
  if (!Number.isFinite(days) || days <= 0) return 0;
  return round2(days * dailyWage);
}

/**
 * 差价 =（实际日工资 − 考勤日工资）× 考勤工时（天）。
 *
 * 等价于「实际最终工资 − 考勤最终工资」，但按日薪差额乘天数算，
 * 两边各四舍五入一次不会把尾差算进差价里。
 * 缺任一方的日薪就返回 null：只有一个数时不叫差价，别用 0 冒充「一样多」。
 */
export function computeWageDiff(
  days: number,
  actualWage: number | null,
  attendanceWage: number | null,
): number | null {
  if (actualWage === null || actualWage === undefined) return null;
  if (attendanceWage === null || attendanceWage === undefined) return null;
  const base = Number.isFinite(days) && days > 0 ? days : 0;
  const value = round2((actualWage - attendanceWage) * base);
  // -0 会一路带到页面上显示成「-¥0.00」，归一成 0。
  return value === 0 ? 0 : value;
}

/**
 * 这批人某个月的考勤工时（小时，含加班）。
 *
 * 工时按当前判定规则现算，和考勤页 / 考勤导出表用同一套函数与同一份设置；
 * 手动改过时长的天按人工值算（`resolveDayHours` 已经处理）。
 */
export async function loadMonthHours(
  userIds: readonly number[],
  month: SalaryMonthContext,
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (userIds.length === 0) return result;

  const pool = getPool();
  const [rows] = await pool.query<
    Array<{
      user_id: number;
      punches: string;
      manual_hours: unknown;
      manual_overtime: unknown;
    } & RowDataPacket>
  >(
    'SELECT `user_id`,`punches`,`manual_hours`,`manual_overtime` FROM `attendance_day` WHERE `user_id` IN (?) AND `work_date` LIKE ?',
    [userIds, `${month.month}-%`],
  );

  const minutes = new Map<number, number>();
  for (const row of rows) {
    const punches = String(row.punches ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const verdict = judgeAttendanceDay(punches, month.settings);
    const resolved = resolveDayHours(verdict, {
      hours: toHoursOrNull(row.manual_hours),
      overtime: toHoursOrNull(row.manual_overtime),
    });
    const userId = Number(row.user_id);
    minutes.set(userId, (minutes.get(userId) ?? 0) + (resolved.hours + resolved.overtime) * 60);
  }

  for (const [userId, total] of minutes) result.set(userId, round1(total / 60));
  return result;
}

function toHoursOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

async function querySalaryRows(
  context: AdminContext,
  query: SalaryListQuery,
  limit: number,
  offset: number,
): Promise<{
  rows: SalaryRow[];
  total: number;
  actualSalaryInUse: boolean;
  deductionSalaryInUse: boolean;
}> {
  const { where, params, departments } = await buildUserListConditions(
    context,
    toUserListQuery(query),
  );

  // 定薪状态：以「两个字段都为空」为未定薪。用它而不是 `= 0`，
  // 是因为 0 元和「还没谈」是两件事，后者才是没定薪。
  if (query.state === 'set') {
    where.push('(`attendance_salary` IS NOT NULL OR `actual_salary` IS NOT NULL)');
  } else if (query.state === 'unset') {
    where.push('(`attendance_salary` IS NULL AND `actual_salary` IS NULL)');
  }

  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const pool = getPool();
  const [[countRows], [rawRows]] = await Promise.all([
    // 顺带数一下「有几个人填了实际工资」：列表要不要留这一列由它决定。
    // 放在同一条统计里而不是算当前页，翻到第二页时列才不会忽然消失。
    pool.query<
      Array<{ total: number; actual: number | null; deduction: number | null } & RowDataPacket>
    >(
      `SELECT COUNT(*) AS total,
              SUM(\`actual_salary\` IS NOT NULL) AS actual,
              SUM(\`deduction_salary\` IS NOT NULL) AS deduction
         FROM \`user\` ${clause}`,
      params,
    ),
    pool.query<SalaryDbRow[]>(
      `SELECT \`id\`,\`username\`,\`nickname\`,${primaryDepartmentSql()} AS \`department_id\`,\`position\`,
              \`attendance_salary\`,\`actual_salary\`,\`deduction_salary\`,\`resign_date\`,\`status\`
         FROM \`user\` ${clause}
        ORDER BY \`id\` ASC
        LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    ),
  ]);

  const departmentNames = new Map(departments.map((dept) => [dept.id, dept.name]));
  const ids = rawRows.map((row) => Number(row.id));
  // 上下班时间可以按月单独设置：这个月一天几个工时，按这个月那份规则算。
  const monthSettings = settingsForMonth(query.settings, query.month);
  const standardDayHours = standardDayHoursOf(monthSettings);
  const [projectMap, hoursMap, paidProjects, departmentTree] = await Promise.all([
    loadUserDepartments(ids),
    loadMonthHours(ids, { month: query.month, settings: monthSettings }),
    loadPaidDepartments(query.month),
    loadDepartmentTree(),
  ]);

  return {
    total: Number(countRows[0]?.total ?? 0),
    actualSalaryInUse: Number(countRows[0]?.actual ?? 0) > 0,
    deductionSalaryInUse: Number(countRows[0]?.deduction ?? 0) > 0,
    rows: rawRows.map((row) => {
      const attendanceSalary = toSalaryAmount(row.attendance_salary);
      const actualSalary = toSalaryAmount(row.actual_salary);
      const deductionSalary = toSalaryAmount(row.deduction_salary);
      const monthHours = hoursMap.get(Number(row.id)) ?? 0;
      const monthDays = computeMonthDays(monthHours, standardDayHours);
      // 发放按项目记：人挂在子部门（前端组）时，看的是它所属项目（技术中心）发没发。
      const projectId = topDepartmentId(departmentTree, Number(row.department_id ?? 0));
      return {
        id: row.id,
        nickname: row.nickname,
        departmentName: joinDepartmentNames(
          Number(row.department_id ?? 0),
          projectMap.get(row.id) ?? [],
          departmentNames,
        ),
        position: row.position ?? '',
        attendanceSalary,
        actualSalary,
        deductionSalary,
        monthHours,
        monthDays,
        // 只有考勤最终工资扣固定月扣除；实际最终工资是对照口径，保持原值。
        finalSalary: computeFinalSalary(monthDays, attendanceSalary, deductionSalary),
        actualFinalSalary: computeFinalSalary(monthDays, actualSalary),
        diff: computeWageDiff(monthDays, actualSalary, attendanceSalary),
        paid: paidProjects.has(projectId),
        resignDate: String(row.resign_date ?? ''),
        status: row.status,
      };
    }),
  };
}

/** 工资设置弹窗里的一行：只带设置工资需要的字段，不算工时、不查发放。 */
export interface SalaryWageRow {
  id: number;
  nickname: string;
  departmentName: string;
  position: string;
  /** 考勤工资（元/日），未填 = null */
  attendanceSalary: number | null;
  /** 实际工资（元/日），未填 = null */
  actualSalary: number | null;
  /** 扣除工资（元/月，固定），未填 = null */
  deductionSalary: number | null;
  /** enable / disable */
  status: string;
}

/**
 * 工资设置弹窗的人员名单：当前数据范围内所有账号（不分页）。
 *
 * 为什么不分页：按岗位批量填工资时要一次改一批人，分页会把同一岗位拆到几页里。
 * 上限沿用导出的 5000 行，正常规模的公司够用；超了也只影响这个弹窗，不影响列表。
 */
export async function listSalaryWages(
  context: AdminContext,
  query: SalaryListQuery,
): Promise<SalaryWageRow[]> {
  const { where, params, departments } = await buildUserListConditions(
    context,
    toUserListQuery(query),
  );
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const pool = getPool();
  const [rows] = await pool.query<SalaryDbRow[]>(
    `SELECT \`id\`,\`username\`,\`nickname\`,${primaryDepartmentSql()} AS \`department_id\`,\`position\`,
            \`attendance_salary\`,\`actual_salary\`,\`deduction_salary\`,\`status\`
       FROM \`user\` ${clause}
      ORDER BY \`id\` ASC
      LIMIT ?`,
    [...params, MAX_EXPORT_ROWS],
  );

  const departmentNames = new Map(departments.map((dept) => [dept.id, dept.name]));
  const projectMap = await loadUserDepartments(rows.map((row) => Number(row.id)));
  return rows.map((row) => ({
    id: Number(row.id),
    nickname: String(row.nickname ?? ''),
    departmentName: joinDepartmentNames(
      Number(row.department_id ?? 0),
      projectMap.get(Number(row.id)) ?? [],
      departmentNames,
    ),
    position: String(row.position ?? ''),
    attendanceSalary: toSalaryAmount(row.attendance_salary),
    actualSalary: toSalaryAmount(row.actual_salary),
    deductionSalary: toSalaryAmount(row.deduction_salary),
    status: String(row.status ?? 'enable'),
  }));
}

/** 三种工资项：考勤工资（算最终工资用）、实际工资（对照）与扣除工资（元/月固定）。 */
export type WageField = 'attendance' | 'actual' | 'deduction';

const WAGE_COLUMN: Record<WageField, string> = {
  attendance: 'attendance_salary',
  actual: 'actual_salary',
  deduction: 'deduction_salary',
};

const WAGE_LABEL: Record<WageField, string> = {
  attendance: '考勤工资',
  actual: '实际工资',
  deduction: '扣除工资',
};

/** 一次最多改多少人：按岗位批量填可能一次上百，给个明确上限防止误提交整库。 */
const MAX_WAGE_ITEMS = 1000;

export function normalizeWageField(value: unknown): WageField {
  if (value === 'attendance' || value === 'actual' || value === 'deduction') return value;
  throw new ApiError('工资类型不正确');
}

/**
 * 批量写工资。
 *
 * 只更新传上来的这些人、这一个字段，另一列原样保留 —— 前端只提交改过的行，
 * 所以「只改实际工资」不会顺手把考勤工资清掉。
 *
 * 写之前统一过 `assertUsersInScope`：数据范围是硬边界，前端传谁的 id 都不能越权。
 */
export async function saveSalaryWages(
  context: AdminContext,
  field: WageField,
  items: unknown,
): Promise<{ field: WageField; updated: number }> {
  if (!Array.isArray(items) || items.length === 0) throw new ApiError('没有要保存的工资');
  if (items.length > MAX_WAGE_ITEMS) throw new ApiError(`一次最多保存 ${MAX_WAGE_ITEMS} 人的工资`);

  const label = WAGE_LABEL[field];
  const amounts = new Map<number, number | null>();
  for (const raw of items) {
    const item = (raw ?? {}) as { userId?: unknown; amount?: unknown };
    const userId = Number(item.userId);
    if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('人员不正确');
    const amount = normalizeSalary(item.amount, label);
    // undefined = 调用方漏传了金额。这里不接受「不改」的语义：批量接口只提交改过的行。
    if (amount === undefined) throw new ApiError(`${label}必须是数字`);
    amounts.set(userId, amount);
  }

  await assertUsersInScope(
    context,
    [...amounts.keys()].map((id) => ({ id })),
  );

  const column = WAGE_COLUMN[field];
  const pool = getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const [userId, amount] of amounts) {
      await connection.query(
        `UPDATE \`user\` SET \`${column}\` = ?, \`update_time\` = ? WHERE \`id\` = ?`,
        [amount, Math.floor(Date.now() / 1000), userId],
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  return { field, updated: amounts.size };
}

/**
 * 列表取数的窗口（LIMIT / OFFSET）。
 *
 * limit = -1 表示不分页：OFFSET 必须归零，一次取到导出上限为止 ——
 * 直接拿 -1 去算 OFFSET 会得到负数，MySQL 直接报语法错。
 */
export function resolveSalaryWindow(
  page: number,
  limit: number,
  maxRows: number,
): { limit: number; offset: number } {
  if (limit === NO_PAGINATION_LIMIT) return { limit: maxRows, offset: 0 };
  return { limit, offset: (Math.max(1, page) - 1) * limit };
}

export async function listSalaries(
  context: AdminContext,
  query: SalaryListQuery,
): Promise<{
  list: SalaryRow[];
  total: number;
  page: number;
  limit: number;
  /** 当前筛选范围内是否有人填了实际工资：决定列表要不要显示那一列 */
  actualSalaryInUse: boolean;
  /** 是否有人填了扣除工资：决定列表要不要显示扣除列 */
  deductionSalaryInUse: boolean;
}> {
  // limit = -1 表示不分页：OFFSET 归零，一次取到导出上限（5000 行）为止。
  const window = resolveSalaryWindow(query.page, query.limit, MAX_EXPORT_ROWS);
  const { rows, total, actualSalaryInUse, deductionSalaryInUse } = await querySalaryRows(
    context,
    query,
    window.limit,
    window.offset,
  );
  return {
    list: rows,
    total,
    page: query.page,
    limit: query.limit,
    actualSalaryInUse,
    deductionSalaryInUse,
  };
}

/** 「对应关系」里可能用到的涉密字段：只有模板真的映射了它们才去解密。 */
export interface SalaryExtraFields {
  idCard: string;
  mobile: string;
  bankName: string;
  bankAccount: string;
  bankCode: string;
}

/**
 * 按 id 批量取身份证 / 手机 / 银行信息（导出填模板用）。
 *
 * 单独一条查询而不是塞进列表 SELECT：这几列是 AES 密文，每翻一页都解密纯属浪费，
 * 而且工资列表本来也不展示它们。只在模板映射了这些列时才调用。
 */
export async function loadSalaryExtras(
  ids: readonly number[],
): Promise<Map<number, SalaryExtraFields>> {
  const map = new Map<number, SalaryExtraFields>();
  if (ids.length === 0) return map;

  const pool = getPool();
  const [rows] = await pool.query<
    Array<{ id: number; mobile: string | null } & Record<string, unknown> & RowDataPacket>
  >(
    'SELECT `id`,`mobile`,`id_card`,`bank_name`,`bank_account`,`bank_code` FROM `user` WHERE `id` IN (?)',
    [ids],
  );

  for (const row of rows) {
    map.set(Number(row.id), {
      idCard: decryptSecretSafe(row.id_card, SECRET_FIELDS.idCard),
      mobile: String(row.mobile ?? ''),
      bankName: decryptSecretSafe(row.bank_name, SECRET_FIELDS.bankName),
      bankAccount: decryptSecretSafe(row.bank_account, SECRET_FIELDS.bankAccount),
      bankCode: decryptSecretSafe(row.bank_code, SECRET_FIELDS.bankCode),
    });
  }
  return map;
}

/**
 * 小计求和：与页面 `summarizeSalaryRows` 同一口径（跳过非数字，逐项 round2）。
 * 独立写一份是因为服务端 SalaryRow 与前端 SalaryItem 类型不同，但字段同名。
 */
export function sumSalaryExportRows(
  rows: readonly SalaryRow[],
  fields: readonly SalarySummaryField[],
): Record<SalarySummaryField, number> {
  const totals = {} as Record<SalarySummaryField, number>;
  for (const field of EXPORT_SUMMARY_FIELDS) totals[field] = 0;
  for (const row of rows) {
    for (const field of fields) {
      const value = row[field];
      if (typeof value === 'number' && Number.isFinite(value)) {
        totals[field] = Math.round((totals[field] + value + Number.EPSILON) * 100) / 100;
      }
    }
  }
  return totals;
}

/** 按每页条数切段；-1（不分段）时整段返回。 */
export function chunkSalaryExportRows(
  rows: readonly SalaryRow[],
  pageSize: number,
): SalaryRow[][] {
  if (pageSize === NO_PAGINATION_LIMIT || rows.length <= pageSize) return [[...rows]];
  const chunks: SalaryRow[][] = [];
  for (let index = 0; index < rows.length; index += pageSize) {
    chunks.push(rows.slice(index, index + pageSize));
  }
  return chunks;
}

/**
 * 导出用：不分页，一次取到上限 +1 条，多出来的那条只用来判断「被截断了」。
 * 与列表共用同一套 where，所以屏幕上看到什么，导出的就是什么。
 */
/** 没出勤的人不交工资表：列表仍照常显示，只有导出时剔除。 */
export function filterExportableSalaryRows(rows: readonly SalaryRow[]): SalaryRow[] {
  return rows.filter((row) => row.monthDays > 0);
}

export async function listSalariesForExport(
  context: AdminContext,
  query: SalaryListQuery,
): Promise<{ rows: SalaryRow[]; total: number; truncated: boolean }> {
  const { rows } = await querySalaryRows(context, query, MAX_EXPORT_ROWS + 1, 0);
  const exportable = filterExportableSalaryRows(rows);
  const truncated = exportable.length > MAX_EXPORT_ROWS;
  return {
    rows: truncated ? exportable.slice(0, MAX_EXPORT_ROWS) : exportable,
    total: exportable.length,
    truncated,
  };
}

export interface SalaryExportMeta {
  operator: string;
  exportedAt: string;
  traceId: string;
  /** 工资月份 YYYY-MM；写进表头和文件名，避免几张工资表混在一起分不清 */
  month?: string;
}

/**
 * 生成工资表 xlsx。
 *
 * 只放工资相关的列 —— 银行卡、身份证这些涉密字段一张工资表也用不上，
 * 少放一列就少一次外泄的机会。金额写成数字（不是字符串），
 * 导出的人拿去做合计、排序时才不用先「转为数值」。
 */
export function buildSalaryExportFile(
  rows: readonly SalaryRow[],
  meta?: SalaryExportMeta,
  paging?: SalaryExportPaging,
): Buffer {
  // 「实际最终工资 / 差价」是跟着实际工资走的：整张表没人填实际工资时不要这两列，
  // 免得交上去一张全是空格的表还得解释半天。
  const withActual = rows.some((row) => row.actualSalary !== null);
  // 扣除工资同样按需出现：整张表没人扣时不占一列，有人扣了才插在考勤工资右边。
  const withDeduction = rows.some((row) => row.deductionSalary !== null);
  const header = [
    '月份',
    '姓名',
    '项目',
    '职位',
    '考勤工资',
    ...(withDeduction ? ['扣除工资（元/月）'] : []),
    '考勤工时（天）',
    '考勤最终工资',
    ...(withActual ? ['实际最终工资', '差价'] : []),
    '是否发薪',
    '定薪状态',
    '账号状态',
  ];
  const toCells = (row: SalaryRow): Array<string | number> => [
    meta?.month ?? '',
    row.nickname,
    row.departmentName,
    row.position,
    row.attendanceSalary ?? '',
    ...(withDeduction ? [row.deductionSalary ?? ''] : []),
    row.monthDays,
    row.finalSalary ?? '',
    ...(withActual ? [row.actualFinalSalary ?? '', row.diff ?? ''] : []),
    row.paid ? '已发放' : '未发放',
    row.attendanceSalary === null && row.actualSalary === null ? '未定薪' : '已定薪',
    row.status === 'disable' ? '停用' : '启用',
  ];

  // 每页条数只对导出生效：按段拼装，段后插小计行；没勾小计时插入可见的页码分隔行
  // （SheetJS 社区版写不出真正的打印分页符，只能留一行标记让打印时人工断页）。
  const pageSize = paging?.pageSize ?? NO_PAGINATION_LIMIT;
  const chunks = chunkSalaryExportRows(rows, pageSize);
  const showSubtotal = paging?.summaryEnabled === true && paging.summaryFields.length > 0;
  const body: Array<Array<string | number>> = [];
  chunks.forEach((chunk, chunkIndex) => {
    for (const row of chunk) body.push(toCells(row));
    if (chunks.length <= 1 || chunkIndex === chunks.length - 1) return;

    if (showSubtotal) {
      const totals = sumSalaryExportRows(chunk, paging!.summaryFields);
      const subtotal: Array<string | number> = toCells(chunk[0]!).map(() => '');
      subtotal[0] = `小计（${chunk.length} 人）`;
      const setTotal = (key: SalarySummaryField, column: number): void => {
        if (paging!.summaryFields.includes(key)) subtotal[column] = totals[key];
      };
      setTotal('attendanceSalary', 4);
      let cursor = 5;
      if (withDeduction) {
        setTotal('deductionSalary', cursor);
        cursor += 1;
      }
      setTotal('monthDays', cursor);
      cursor += 1;
      setTotal('finalSalary', cursor);
      if (withActual) {
        setTotal('actualFinalSalary', cursor);
        cursor += 1;
        setTotal('diff', cursor);
      }
      body.push(subtotal);
    } else {
      const marker = toCells(chunk[0]!).map(() => '');
      marker[0] = `—— 第 ${chunkIndex + 1} 页 ——`;
      body.push(marker);
    }
  });

  const sheet = XLSX.utils.aoa_to_sheet([
    header,
    ...body,
    ...(meta
      ? [[], [`# 本文件由 ${meta.operator} 于 ${meta.exportedAt} 导出（追踪号 ${meta.traceId}）。仅限内部使用，禁止外传。`]]
      : []),
  ]);
  sheet['!cols'] = [
    { wch: 10 },
    { wch: 14 },
    { wch: 26 },
    { wch: 16 },
    { wch: 12 },
    ...(withDeduction ? [{ wch: 16 }] : []),
    { wch: 12 },
    { wch: 12 },
    ...(withActual ? [{ wch: 14 }, { wch: 12 }] : []),
    { wch: 10 },
    { wch: 10 },
    { wch: 10 },
  ];

  const workbook = XLSX.utils.book_new();
  if (meta) {
    workbook.Props = {
      Title: '工资表',
      Subject: '工资数据，仅限内部使用',
      Author: meta.operator,
      Comments: `导出时间 ${meta.exportedAt}；追踪号 ${meta.traceId}；禁止外传。`,
      LastAuthor: meta.operator,
      CreatedDate: new Date(),
    };
  }
  XLSX.utils.book_append_sheet(workbook, sheet, '工资表');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
