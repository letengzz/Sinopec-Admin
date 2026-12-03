/**
 * 工资发放的月份口径：
 *
 *   · `recentMonths` 必须连续且倒序（弹窗按这个顺序列月份，缺一个月就会漏标）；
 *   · `isMonthKey` 只认 YYYY-MM，脏值直接丢（月份进 SQL 前必须过这一关）。
 */
import { describe, expect, it } from 'vitest';
import { isMonthKey, recentMonths } from '../server/utils/auth/salary-payout';

describe('recentMonths', () => {
  it('返回连续的 12 个月，新的在前', () => {
    const months = recentMonths(12);
    expect(months).toHaveLength(12);
    expect(new Set(months).size).toBe(12);
    expect(months[0]! > months[1]!).toBe(true);

    // 相邻两项正好差一个月（跨年也要对）
    for (let index = 1; index < months.length; index += 1) {
      const [prevYear, prevMonth] = months[index - 1]!.split('-').map(Number) as [number, number];
      const [year, month] = months[index]!.split('-').map(Number) as [number, number];
      const expected = prevMonth === 1 ? [prevYear - 1, 12] : [prevYear, prevMonth - 1];
      expect([year, month]).toEqual(expected);
    }
  });
});

describe('isMonthKey', () => {
  it('只认 YYYY-MM', () => {
    expect(isMonthKey('2026-11')).toBe(true);
    expect(isMonthKey('2026-1')).toBe(false);
    expect(isMonthKey('2026-13')).toBe(false);
    expect(isMonthKey('2026-00')).toBe(false);
    expect(isMonthKey('2026-11-01')).toBe(false);
    expect(isMonthKey(202611)).toBe(false);
    expect(isMonthKey(null)).toBe(false);
  });
});
