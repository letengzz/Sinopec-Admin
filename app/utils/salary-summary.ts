/**
 * 工资列表的「分页与小计」规则。
 *
 * 两条规则都只作用于屏幕上的列表，不影响导出表：导出是一整张连续的表，
 * 硬切成每页 N 行、中间插小计，反而没法直接拿去排序或透视。
 */
import type { SalaryItem } from '../types/salary';

/**
 * 可以做小计的列：都是数值列。
 * 姓名、项目、发薪状态这些列求和无意义，不放进选择器里。
 */
export type SalarySummaryField =
  | 'attendanceSalary'
  | 'actualSalary'
  | 'deductionSalary'
  | 'monthDays'
  | 'finalSalary'
  | 'actualFinalSalary'
  | 'diff';

export const SALARY_SUMMARY_FIELDS: readonly SalarySummaryField[] = [
  'attendanceSalary',
  'actualSalary',
  'deductionSalary',
  'monthDays',
  'finalSalary',
  'actualFinalSalary',
  'diff',
];

/** 默认小计列：打开工资表先看工时与考勤最终工资。 */
export const DEFAULT_SALARY_SUMMARY_FIELDS: readonly SalarySummaryField[] = ['monthDays', 'finalSalary'];

/** 每页条数填这个值表示不分页：一次把当前筛选结果全取回来。 */
export const NO_PAGINATION = -1;

// 显式标成 number：不标的话这里会被推断成字面量 10，
// ref(DEFAULT_PAGE_SIZE) 就成了 Ref<10>，输入框往里赋值时直接类型报错。
export const DEFAULT_PAGE_SIZE = 10;
export const MIN_PAGE_SIZE = 1;
/** 手工输入的条数上限：再大就该用「不分页」了，别让一次请求把几百毫秒拖成几秒。 */
export const MAX_PAGE_SIZE = 500;

/**
 * 每页条数归一：设置里是手工输入，只做边界处理，不改用户填的数。
 *
 * 规则：
 *   · -1（以及任何负数）→ 不分页：手滑成 -5 也该当「不分页」，不能当成每页 5 条；
 *   · 0 / 小数 / 超大值 → 夹到 1 ~ 500，输入框允许 0 但每页 0 条是空表；
 *   · 空值 / 非数字 → 默认 10 条。
 */
export function normalizePageSize(value: unknown): number {
  // 空值要单独挡掉：Number(null) 是 0，会被当成「每页 1 条」。
  if (value === null || value === undefined || value === '') return DEFAULT_PAGE_SIZE;
  const size = Math.round(Number(value));
  if (!Number.isFinite(size)) return DEFAULT_PAGE_SIZE;
  if (size < 0) return NO_PAGINATION;
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, size));
}

/** 当前条数是否表示「不分页」：列表、页脚、行号都按它分支。 */
export function isNoPagination(size: number): boolean {
  return size === NO_PAGINATION;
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
