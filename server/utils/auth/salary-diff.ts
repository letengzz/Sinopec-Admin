/**
 * 最终差价：**还没发薪的离职员工**，把各未发月份的差价加起来。
 *
 * 差价 =（实际日工资 − 考勤日工资）× 当月考勤工时（天），与列表最后一列同一口径；
 * 一个月的工时按那个月自己的上下班规则折成天，不拿今天的规则去套上个月。
 *
 * 只统计「两种工资都填了、并且填了离职日期」的人：
 * - 没填实际工资的人没有差价这回事（一个数减不了）；
 * - 在职的人这个月迟早要发，不该混进「补差价」的清单里。
 *
 * 已发薪的月份直接跳过（`salary_payout` 里有记录就是发了），
 * 所以「这个月点了发放」之后，这张表里对应的月份会自己消失。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { getPool } from '../../database/pool';
import { settingsForMonth } from '../../../app/utils/attendance';
import {
  computeMonthDays,
  computeWageDiff,
  joinDepartmentNames,
  loadMonthHours,
  toUserListQuery,
} from './salary-service';
import type { SalaryListQuery } from './salary-service';
import { buildUserListConditions, loadUserDepartments, toSalaryAmount } from './user-service';
import { standardDayHoursOf } from './attendance-rule-settings';
import { loadDepartmentTree, topDepartmentId } from './department-scope';
import { loadPaidDepartmentMap } from './salary-payout';
import type { AdminContext } from './rbac';
import { primaryDepartmentSql } from './user-department';

/** 一个人某个月的未发差价。 */
export interface SalaryDiffMonth {
  /** YYYY-MM */
  month: string;
  /** 那个月的考勤工时（天） */
  days: number;
  /** 那个月的差价（元），按当月日薪差 × 天数算 */
  diff: number;
}

/** 一个离职员工的所有未发月份。 */
export interface SalaryDiffRow {
  id: number;
  nickname: string;
  departmentName: string;
  /** 离职日期 YYYY-MM-DD */
  resignDate: string;
  /** 未发月份明细，按月份正序（最早的在前面） */
  months: SalaryDiffMonth[];
  /** 未发月份数 */
  monthCount: number;
  /** 未发月份的工时合计（天） */
  days: number;
  /** 未发月份的差价合计（元）：负数 = 实际工资低于考勤工资，要往回扣 */
  diff: number;
}

export interface SalaryDiffResult {
  rows: SalaryDiffRow[];
  /** 涉及到的未发月份，倒序（最近的在前），给弹窗上方做一句摘要 */
  months: string[];
  /** 总差价（元） */
  totalDiff: number;
  /** 未发月份工时合计（天） */
  totalDays: number;
}

/**
 * 把明细行汇总成弹窗要的结构。
 *
 * 单独抽出来是为了能测：排序（差价大的在前）、总差价、涉及月份都在这一个函数里，
 * 不依赖数据库就能验「负数是不是排到最后」「0 元行要不要留」。
 */
export function summarizeSalaryDiff(rows: readonly SalaryDiffRow[]): SalaryDiffResult {
  // 差价为 0 的行（两种工资一样 / 那个月没上班）留在明细里没有意义，
  // 但整行删掉又会让人以为这人漏了。保留行，只把 0 元的月份剔掉。
  const cleaned = rows
    .map((row) => {
      const months = row.months.filter((item) => item.days > 0 && item.diff !== 0);
      return {
        ...row,
        months,
        monthCount: months.length,
        days: round2(months.reduce((sum, item) => sum + item.days, 0)),
        diff: round2(months.reduce((sum, item) => sum + item.diff, 0)),
      };
    })
    .filter((row) => row.months.length > 0)
    // 差价大的排前面：这张表就是用来决定「先补谁」的。
    .sort((left, right) => right.diff - left.diff || left.id - right.id);

  const months = [...new Set(cleaned.flatMap((row) => row.months.map((item) => item.month)))]
    .sort()
    .reverse();

  return {
    rows: cleaned,
    months,
    totalDiff: round2(cleaned.reduce((sum, row) => sum + row.diff, 0)),
    totalDays: round2(cleaned.reduce((sum, row) => sum + row.days, 0)),
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

interface DiffUserRow extends RowDataPacket {
  id: number;
  nickname: string;
  department_id: number | null;
  attendance_salary: string | number | null;
  actual_salary: string | number | null;
  resign_date: string | null;
}

interface AttendanceMonthRow extends RowDataPacket {
  user_id: number;
  month: string;
}

/**
 * 弹窗数据：未发薪的离职员工 → 每个未发月份的差价。
 *
 * 逻辑上就是「列表那一列按人、按月份加起来」，所以直接复用列表的取数函数，
 * 不另写一套工时算法 —— 两处算得不一样的话，弹窗和列表对不上比没有这个弹窗更糟。
 */
export async function listSalaryDiffs(
  context: AdminContext,
  query: SalaryListQuery,
): Promise<SalaryDiffResult> {
  const { where, params, departments } = await buildUserListConditions(
    context,
    toUserListQuery(query),
  );
  // 离职 + 两种日薪都填了才可能有差价（resign_date 是 '' / NULL 都算在职）。
  where.push("COALESCE(`resign_date`, '') <> ''");
  where.push('`attendance_salary` IS NOT NULL');
  where.push('`actual_salary` IS NOT NULL');
  const clause = `WHERE ${where.join(' AND ')}`;

  const pool = getPool();
  const [users] = await pool.query<DiffUserRow[]>(
    `SELECT \`id\`,\`nickname\`,${primaryDepartmentSql()} AS \`department_id\`,
            \`attendance_salary\`,\`actual_salary\`,\`resign_date\`
       FROM \`user\` ${clause}
      ORDER BY \`id\` ASC`,
    params,
  );
  if (users.length === 0) return summarizeSalaryDiff([]);

  const userIds = users.map((row) => Number(row.id));
  // 发放按项目记：同一个月，技术中心发了不代表生产部也发了 ——
  // 所以先把这个人的部门折成项目，再按月看那个项目发没发。
  const [paidProjects, departmentTree] = await Promise.all([
    loadPaidDepartmentMap(),
    loadDepartmentTree(),
  ]);
  const projectOf = new Map(
    users.map((row) => [Number(row.id), topDepartmentId(departmentTree, Number(row.department_id ?? 0))]),
  );

  // 这些人有考勤记录的月份：只按「真的上过班」的月份算，
  // 离职后空着的月份不该出现在补差价清单里。
  const [monthRows] = await pool.query<AttendanceMonthRow[]>(
    `SELECT \`user_id\`, DATE_FORMAT(\`work_date\`, '%Y-%m') AS \`month\`
       FROM \`attendance_day\`
      WHERE \`user_id\` IN (?)
      GROUP BY \`user_id\`, \`month\``,
    [userIds],
  );

  const monthsByUser = new Map<number, string[]>();
  for (const row of monthRows) {
    const userId = Number(row.user_id);
    const month = String(row.month);
    const projectId = projectOf.get(userId) ?? 0;
    // 没有项目的人（projectId = 0）不参与「已发」判定：没人能给这种账号点发放。
    if (projectId > 0 && paidProjects.get(month)?.has(projectId)) continue;
    const list = monthsByUser.get(userId) ?? [];
    list.push(month);
    monthsByUser.set(userId, list);
  }

  // 同一个月的人一起查一次工时：30 个人 × 12 个月不该变成 360 次查询。
  const usersByMonth = new Map<string, number[]>();
  for (const [userId, months] of monthsByUser) {
    for (const month of months) {
      const list = usersByMonth.get(month) ?? [];
      list.push(userId);
      usersByMonth.set(month, list);
    }
  }
  const hoursByMonth = new Map<string, Map<number, number>>();
  await Promise.all(
    [...usersByMonth.entries()].map(async ([month, ids]) => {
      // 每个月的工时按那个月自己的上下班规则算。
      const hours = await loadMonthHours(ids, {
        month,
        settings: settingsForMonth(query.settings, month),
      });
      hoursByMonth.set(month, hours);
    }),
  );

  const departmentNames = new Map(departments.map((dept) => [dept.id, dept.name]));
  const projectMap = await loadUserDepartments(userIds);

  const rows: SalaryDiffRow[] = users.map((user) => {
    const userId = Number(user.id);
    const attendanceSalary = toSalaryAmount(user.attendance_salary);
    const actualSalary = toSalaryAmount(user.actual_salary);
    const months = (monthsByUser.get(userId) ?? [])
      .sort()
      .map<SalaryDiffMonth>((month) => {
        const standardDayHours = standardDayHoursOf(settingsForMonth(query.settings, month));
        const hours = hoursByMonth.get(month)?.get(userId) ?? 0;
        const days = computeMonthDays(hours, standardDayHours);
        return {
          month,
          days,
          diff: computeWageDiff(days, actualSalary, attendanceSalary) ?? 0,
        };
      });

    return {
      id: userId,
      nickname: String(user.nickname ?? ''),
      departmentName: joinDepartmentNames(
        Number(user.department_id ?? 0),
        projectMap.get(userId) ?? [],
        departmentNames,
      ),
      resignDate: String(user.resign_date ?? ''),
      months,
      monthCount: months.length,
      days: round2(months.reduce((sum, item) => sum + item.days, 0)),
      diff: round2(months.reduce((sum, item) => sum + item.diff, 0)),
    };
  });

  return summarizeSalaryDiff(rows);
}
