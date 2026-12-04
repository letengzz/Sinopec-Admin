import { describe, expect, it } from 'vitest';
import {
  applyDeductionToMonth,
  deductionHoursOf,
  planAttendanceDeduction,
  roundDeductionHours,
  standardWorkMinutes,
} from '../app/utils/attendance-deduction';
import type { AttendanceRuleSettings } from '../app/utils/attendance';

const settings: AttendanceRuleSettings = {
  rules: [
    { time: '08:30', late: 0, early: 0 },
    { time: '12:00', late: 0, early: 0 },
    { time: '13:30', late: 0, early: 0 },
    { time: '18:00', late: 0, early: 0 },
  ],
  singlePunchCounts: false,
  missingMiddleCounts: false,
  middleOnlyCounts: false,
  lateStayCounts: true,
};

describe('standardWorkMinutes', () => {
  it('上午段 + 下午段，午休不算工时', () => {
    expect(standardWorkMinutes(settings)).toBe(480);
  });

  it('时间被改坏时退回 8 小时', () => {
    const broken: AttendanceRuleSettings = {
      ...settings,
      rules: [
        { time: '12:00', late: 0, early: 0 },
        { time: '08:30', late: 0, early: 0 },
        { time: '18:00', late: 0, early: 0 },
        { time: '13:30', late: 0, early: 0 },
      ],
    };
    expect(standardWorkMinutes(broken)).toBe(480);
  });
});

describe('roundDeductionHours', () => {
  it('就近取 0.5：4.4 与 4.6 都记 4.5', () => {
    expect(roundDeductionHours(4.4)).toBe(4.5);
    expect(roundDeductionHours(4.6)).toBe(4.5);
  });

  it('不足半点按半点算', () => {
    expect(roundDeductionHours(0.2)).toBe(0.5);
    expect(roundDeductionHours(0.9)).toBe(1);
  });

  it('0 与非法值不扣', () => {
    expect(roundDeductionHours(0)).toBe(0);
    expect(roundDeductionHours(-1)).toBe(0);
    expect(roundDeductionHours(Number.NaN)).toBe(0);
  });
});

describe('deductionHoursOf', () => {
  it('金额 ÷ 日工资 × 标准日工时', () => {
    // 100 / 200 = 0.5 天 → 4 小时
    expect(deductionHoursOf(100, 200, 480)).toBe(4);
    // 200 / 200 = 1 天 → 8 小时
    expect(deductionHoursOf(200, 200, 480)).toBe(8);
  });

  it('结果按 0.5 取整：120 / 200 × 8 = 4.8 → 5', () => {
    expect(deductionHoursOf(120, 200, 480)).toBe(5);
  });

  it('缺日工资或金额不扣', () => {
    expect(deductionHoursOf(100, null, 480)).toBe(0);
    expect(deductionHoursOf(100, 0, 480)).toBe(0);
    expect(deductionHoursOf(0, 200, 480)).toBe(0);
    expect(deductionHoursOf(null, 200, 480)).toBe(0);
  });
});

describe('planAttendanceDeduction', () => {
  it('最后一天干了 4 小时、要扣 5 小时：先扣光最后一天，再往前一天扣 1 小时', () => {
    const plan = planAttendanceDeduction(5, [
      { workDate: '2026-10-29', hours: 8 },
      { workDate: '2026-10-30', hours: 4 },
    ]);

    expect(plan.startDate).toBe('2026-10-30');
    expect(plan.entries).toEqual([
      { workDate: '2026-10-30', hours: 4 },
      { workDate: '2026-10-29', hours: 1 },
    ]);
    expect(plan.deductedHours).toBe(5);
    expect(plan.unallocatedHours).toBe(0);
  });

  it('离职当天的加班也参与扣工时', () => {
    const plan = planAttendanceDeduction(5, [
      { workDate: '2026-10-29', hours: 8 },
      { workDate: '2026-10-30', hours: 6 },
    ]);

    expect(plan.entries).toEqual([{ workDate: '2026-10-30', hours: 5 }]);
  });

  it('跳过没有工时的日子（周末 / 请假），只在前一个有考勤的日子扣', () => {
    const plan = planAttendanceDeduction(5, [
      { workDate: '2026-10-23', hours: 8 },
      { workDate: '2026-10-26', hours: 4 },
      { workDate: '2026-10-27', hours: 0 },
    ]);

    expect(plan.entries).toEqual([
      { workDate: '2026-10-26', hours: 4 },
      { workDate: '2026-10-23', hours: 1 },
    ]);
  });

  it('考勤天数全扣光也扣不完时，余下的记成未扣', () => {
    const plan = planAttendanceDeduction(10, [
      { workDate: '2026-10-30', hours: 4 },
      { workDate: '2026-10-29', hours: 3 },
    ]);

    expect(plan.deductedHours).toBe(7);
    expect(plan.unallocatedHours).toBe(3);
    expect(plan.requestedHours).toBe(10);
  });

  it('没有任何考勤天时全记未扣', () => {
    const plan = planAttendanceDeduction(2, []);
    expect(plan.startDate).toBeNull();
    expect(plan.entries).toEqual([]);
    expect(plan.unallocatedHours).toBe(2);
  });

  it('金额算不出工时（0 小时）时什么都不扣', () => {
    const plan = planAttendanceDeduction(0, [{ workDate: '2026-10-30', hours: 8 }]);
    expect(plan.entries).toEqual([]);
    expect(plan.startDate).toBe('2026-10-30');
    expect(plan.deductedHours).toBe(0);
    expect(plan.unallocatedHours).toBe(0);
  });
});

describe('applyDeductionToMonth', () => {
  /** 一个月 30 天、每天 9 小时的满勤，方便逐格断言。 */
  function fullMonth(): { hours: number[]; overtime: number[] } {
    return {
      hours: Array.from({ length: 30 }, () => 9),
      overtime: Array.from({ length: 30 }, () => 0),
    };
  }

  it('先扣当天的正班：30 号扣 4 小时 → 正班 9 → 5', () => {
    const target = fullMonth();
    applyDeductionToMonth(target, '2026-10', [{ workDate: '2026-10-30', hours: 4 }]);

    expect(target.hours[29]).toBe(5);
    expect(target.overtime[29]).toBe(0);
  });

  it('正班不够时吃当天加班：29 号 4 小时正班 + 2 小时加班，扣 5 小时 → 正班 0、加班 1', () => {
    const target = {
      hours: Array.from({ length: 30 }, () => 0),
      overtime: Array.from({ length: 30 }, () => 0),
    };
    target.hours[28] = 4;
    target.overtime[28] = 2;

    applyDeductionToMonth(target, '2026-10', [{ workDate: '2026-10-29', hours: 5 }]);

    expect(target.hours[28]).toBe(0);
    expect(target.overtime[28]).toBe(1);
  });

  it('只改本月：跨月分摊的另一半留给那个月自己', () => {
    const target = fullMonth();
    applyDeductionToMonth(target, '2026-10', [
      { workDate: '2026-11-02', hours: 4 },
      { workDate: '2026-10-30', hours: 2 },
    ]);

    // 11 月那一条不属于这张表，10 月只承担自己那 2 小时。
    expect(target.hours[29]).toBe(7);
    expect(target.hours.reduce((sum, item) => sum + item, 0)).toBe(30 * 9 - 2);
  });

  it('日期越界（31 号遇上 30 天的月份）直接跳过，不写坏数组', () => {
    const target = fullMonth();
    applyDeductionToMonth(target, '2026-10', [{ workDate: '2026-10-31', hours: 3 }]);

    expect(target.hours).toHaveLength(30);
    expect(target.hours[29]).toBe(9);
    expect(target.overtime[29]).toBe(0);
  });
});
