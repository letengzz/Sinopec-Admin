/**
 * 「最终差价」汇总的单测。
 *
 * 这张表的用途只有一个：告诉人「还欠谁、欠多少」。所以重点在三件事 ——
 * 差价大的排前面、0 元的月份不要占位、负数（实际低于考勤）不能被当成 0 丢掉。
 */
import { describe, expect, it } from 'vitest';
import { summarizeSalaryDiff, type SalaryDiffRow } from '../server/utils/auth/salary-diff';

function row(overrides: Partial<SalaryDiffRow> = {}): SalaryDiffRow {
  return {
    id: 1,
    nickname: '张三',
    departmentName: '技术中心',
    resignDate: '2026-10-15',
    months: [
      { month: '2026-09', days: 22, diff: 440 },
      { month: '2026-10', days: 10, diff: 200 },
    ],
    monthCount: 2,
    days: 32,
    diff: 640,
    ...overrides,
  };
}

describe('summarizeSalaryDiff', () => {
  it('按人累加未发月份：2 个月 → 人数 / 工时 / 差价都对得上', () => {
    const result = summarizeSalaryDiff([row()]);
    expect(result.rows[0]?.days).toBe(32);
    expect(result.rows[0]?.diff).toBe(640);
    expect(result.rows[0]?.monthCount).toBe(2);
    expect(result.totalDiff).toBe(640);
    expect(result.totalDays).toBe(32);
  });

  it('差价大的排前面：这张表就是用来决定「先补谁」的', () => {
    const result = summarizeSalaryDiff([
      row({ id: 1, nickname: '少的', months: [{ month: '2026-10', days: 5, diff: 50 }] }),
      row({ id: 2, nickname: '多的', months: [{ month: '2026-09', days: 20, diff: 900 }] }),
    ]);
    expect(result.rows.map((item) => item.nickname)).toEqual(['多的', '少的']);
  });

  it('差价为 0 的月份与整行为 0 的人都不出现：那只是「不用补」，不是欠款', () => {
    const result = summarizeSalaryDiff([
      row({
        months: [
          { month: '2026-09', days: 22, diff: 0 },
          { month: '2026-10', days: 10, diff: 200 },
        ],
      }),
      row({ id: 2, nickname: '已结清', months: [{ month: '2026-09', days: 22, diff: 0 }] }),
    ]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.months).toEqual([{ month: '2026-10', days: 10, diff: 200 }]);
    expect(result.totalDiff).toBe(200);
  });

  it('负数差价保留：实际工资低于考勤工资时要往回扣，不能被当成 0', () => {
    const result = summarizeSalaryDiff([
      row({ months: [{ month: '2026-10', days: 10, diff: -300 }] }),
    ]);
    expect(result.rows[0]?.diff).toBe(-300);
    expect(result.totalDiff).toBe(-300);
  });

  it('涉及月份去重后倒序：跨人的同一个月只算一次，最近的在最前', () => {
    const result = summarizeSalaryDiff([
      row(),
      row({ id: 2, months: [{ month: '2026-11', days: 8, diff: 80 }] }),
    ]);
    expect(result.months).toEqual(['2026-11', '2026-10', '2026-09']);
  });

  it('空表返回全 0，不抛错（弹窗要能显示空态）', () => {
    expect(summarizeSalaryDiff([])).toEqual({
      rows: [],
      months: [],
      totalDiff: 0,
      totalDays: 0,
    });
  });
});
