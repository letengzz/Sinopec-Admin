/**
 * 工资列表「分页与小计」规则的单测。
 *
 * 小计是财务直接对着屏幕核数的，算错一列比没有这一列更糟：
 * 这里锁住「只算当前页」「只算勾选列」「null 不参与」和两位小数四件事。
 */
import { describe, expect, it } from 'vitest';
import type { SalaryItem } from '../app/types/salary';
import {
  DEFAULT_PAGE_SIZE,
  DEFAULT_SALARY_SUMMARY_FIELDS,
  MAX_PAGE_SIZE,
  MIN_PAGE_SIZE,
  normalizePageSize,
  normalizeSummaryFields,
  summarizeSalaryRows,
} from '../app/utils/salary-summary';

function row(overrides: Partial<SalaryItem> = {}): SalaryItem {
  return {
    id: 1,
    nickname: '张三',
    departmentName: '技术中心',
    position: '工程师',
    attendanceSalary: 300,
    actualSalary: null,
    monthHours: 176,
    monthDays: 22,
    finalSalary: 6600,
    actualFinalSalary: null,
    diff: null,
    paid: false,
    resignDate: '',
    status: 'enable',
    ...overrides,
  };
}

describe('normalizePageSize', () => {
  it('正常数字原样保留，字符串也能认', () => {
    expect(normalizePageSize(20)).toBe(20);
    expect(normalizePageSize('21')).toBe(21);
    // 输入框可能给出小数：按四舍五入取整，否则 OFFSET 会变成小数。
    expect(normalizePageSize(20.6)).toBe(21);
  });

  it('过小 / 过大 / 脏值都退回安全区间', () => {
    expect(normalizePageSize(0)).toBe(MIN_PAGE_SIZE);
    expect(normalizePageSize(-8)).toBe(MIN_PAGE_SIZE);
    expect(normalizePageSize(9999)).toBe(MAX_PAGE_SIZE);
    expect(normalizePageSize('abc')).toBe(DEFAULT_PAGE_SIZE);
    expect(normalizePageSize(null)).toBe(DEFAULT_PAGE_SIZE);
    expect(normalizePageSize(undefined)).toBe(DEFAULT_PAGE_SIZE);
  });
});

describe('normalizeSummaryFields', () => {
  it('去掉未知字段，并按固定列顺序排列', () => {
    expect(normalizeSummaryFields(['diff', 'name', 'monthDays', 'diff'])).toEqual(['monthDays', 'diff']);
  });

  it('不是数组时回落到默认列', () => {
    expect(normalizeSummaryFields(undefined)).toEqual([...DEFAULT_SALARY_SUMMARY_FIELDS]);
    expect(normalizeSummaryFields('monthDays')).toEqual([...DEFAULT_SALARY_SUMMARY_FIELDS]);
    // 空的勾选结果是合法状态：用户就是不想小计任何列。
    expect(normalizeSummaryFields([])).toEqual([]);
  });
});

describe('summarizeSalaryRows', () => {
  it('只对当前页的行求和，不是整表合计', () => {
    const page = [row({ id: 1, monthDays: 22, finalSalary: 6600 }), row({ id: 2, monthDays: 0.5, finalSalary: 150 })];
    const totals = summarizeSalaryRows(page, ['monthDays', 'finalSalary']);
    expect(totals.monthDays).toBe(22.5);
    expect(totals.finalSalary).toBe(6750);
  });

  it('没勾选的列保持 0，不会把别的列的数带进来', () => {
    const totals = summarizeSalaryRows([row()], ['monthDays']);
    expect(totals.monthDays).toBe(22);
    expect(totals.finalSalary).toBe(0);
    expect(totals.attendanceSalary).toBe(0);
  });

  it('null（未定薪 / 没填实际工资）跳过，按 0 计也不影响结果', () => {
    const rows = [
      row({ id: 1, actualSalary: 320, actualFinalSalary: 7040, diff: 440 }),
      row({ id: 2, actualSalary: null, actualFinalSalary: null, diff: null }),
    ];
    const totals = summarizeSalaryRows(rows, ['actualSalary', 'actualFinalSalary', 'diff']);
    expect(totals.actualSalary).toBe(320);
    expect(totals.actualFinalSalary).toBe(7040);
    expect(totals.diff).toBe(440);
  });

  it('金额保留两位小数：逐行累加不出现 0.30000000000000004', () => {
    const rows = [row({ id: 1, diff: 0.1 }), row({ id: 2, diff: 0.2 })];
    const totals = summarizeSalaryRows(rows, ['diff']);
    expect(totals.diff).toBe(0.3);
  });

  it('空页 / 空勾选都返回全 0，调用方可以直接格式化', () => {
    expect(summarizeSalaryRows([], ['monthDays']).monthDays).toBe(0);
    expect(summarizeSalaryRows([row()], []).finalSalary).toBe(0);
  });
});
