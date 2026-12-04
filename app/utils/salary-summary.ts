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

/** 每页条数档位：与用户管理等其它列表的分页器用同一组选项。 */
export const PAGE_SIZE_OPTIONS = [10, 20, 50] as const;

/** 默认小计列：打开工资表先看工时与考勤最终工资。 */
export const DEFAULT_SALARY_SUMMARY_FIELDS: readonly SalarySummaryField[] = ['monthDays', 'finalSalary'];

// 显式标成 number：不标的话这里会被推断成字面量 10，
// ref(DEFAULT_PAGE_SIZE) 就成了 Ref<10>，页脚改档位时赋值直接类型报错。
export const DEFAULT_PAGE_SIZE: number = PAGE_SIZE_OPTIONS[0];

/**
 * 每页条数归一：只认分页器给出的三档，其它值吸附到最近的一档。
 *
 * 页脚下拉里选不到 25 条，设置里存着 25 就会显示成一个「选不到的数字」；
 * 吸附之后，设置和页脚永远是同一个值。
 */
export function normalizePageSize(value: unknown): number {
  // 空值要单独挡掉：Number(null) 是 0，会被当成「用户想每页最小档」。
  if (value === null || value === undefined || value === '') return DEFAULT_PAGE_SIZE;
  const size = Math.round(Number(value));
  if (!Number.isFinite(size)) return DEFAULT_PAGE_SIZE;
  return PAGE_SIZE_OPTIONS.reduce(
    (best, option) => (Math.abs(option - size) < Math.abs(best - size) ? option : best),
    DEFAULT_PAGE_SIZE,
  );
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
