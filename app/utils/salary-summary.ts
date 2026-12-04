/**
 * 工资列表的「分页与小计」规则。
 *
 * 两条规则都只作用于屏幕上的列表，不影响导出表：导出是一整张连续的表，
 * 硬切成每页 20 行、中间插小计，反而没法直接拿去排序或透视。
 */
import type { SalaryItem } from '../types/salary';

/**
 * 可以做小计的列：都是数值列。
 * 姓名、项目、发薪状态这些列求和无意义，不放进选择器里。
 */
export type SalarySummaryField =
  | 'attendanceSalary'
  | 'actualSalary'
  | 'monthDays'
  | 'finalSalary'
  | 'actualFinalSalary'
  | 'diff';

export const SALARY_SUMMARY_FIELDS: readonly SalarySummaryField[] = [
  'attendanceSalary',
  'actualSalary',
  'monthDays',
  'finalSalary',
  'actualFinalSalary',
  'diff',
];

/** 默认小计列：打开工资表先看工时与考勤最终工资。 */
export const DEFAULT_SALARY_SUMMARY_FIELDS: readonly SalarySummaryField[] = ['monthDays', 'finalSalary'];

export const DEFAULT_PAGE_SIZE = 20;
export const MIN_PAGE_SIZE = 5;
export const MAX_PAGE_SIZE = 200;

/** 每页条数归一：本地存的可能是旧值、手改的 0 或超大值，统一夹到合理区间。 */
export function normalizePageSize(value: unknown): number {
  // 空值要单独挡掉：Number(null) 是 0，直接夹区间会被当成「用户想每页 5 条」。
  if (value === null || value === undefined || value === '') return DEFAULT_PAGE_SIZE;
  const size = Math.round(Number(value));
  if (!Number.isFinite(size)) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, size));
}

/** 小计字段归一：只保留已知字段，顺序按固定列顺序，重复项自然去掉。 */
export function normalizeSummaryFields(value: unknown): SalarySummaryField[] {
  if (!Array.isArray(value)) return [...DEFAULT_SALARY_SUMMARY_FIELDS];
  return SALARY_SUMMARY_FIELDS.filter((field) => value.includes(field));
}

/** 金额两位小数：逐行累加 0.1 + 0.2 会得到 0.30000000000000004。 */
function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * 当前页小计。
 *
 * 只对传入的行（也就是这一页）求和 —— 「每页小计」不是整表合计，
 * 翻到第二页看到的是第二页自己的数。
 * null（未定薪 / 没填实际工资）直接跳过：按 0 计和跳过结果一样，
 * 但跳过不会把「一个都没填」的列算成有值。
 */
export function summarizeSalaryRows(
  rows: readonly SalaryItem[],
  fields: readonly SalarySummaryField[],
): Record<SalarySummaryField, number> {
  const totals = {} as Record<SalarySummaryField, number>;
  for (const field of SALARY_SUMMARY_FIELDS) totals[field] = 0;

  for (const row of rows) {
    for (const field of fields) {
      const value = row[field];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      totals[field] = round2(totals[field] + value);
    }
  }
  return totals;
}
