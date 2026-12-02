import { describe, expect, it } from 'vitest';
import {
  deductionHoursOf,
  differenceAmountOf,
  differenceHoursOf,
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
  });
});

describe('differenceAmountOf', () => {
  it('差价金额 = (考勤工资 − 实际工资) × 考勤天数', () => {
    // 日差价 40 元，考勤 160 小时 = 20 天 → 800 元
    expect(differenceAmountOf(300, 260, 160, 480)).toBe(800);
  });

  it('半个月就按半个月算：4 小时 = 0.5 天', () => {
    expect(differenceAmountOf(300, 260, 4, 480)).toBe(20);
  });

  it('实际工资不低于考勤工资时不产生差价', () => {
    expect(differenceAmountOf(300, 300, 160, 480)).toBe(0);
    expect(differenceAmountOf(300, 320, 160, 480)).toBe(0);
  });

  it('没考勤工时或没工资时不产生差价', () => {
    expect(differenceAmountOf(300, 260, 0, 480)).toBe(0);
    expect(differenceAmountOf(null, 260, 160, 480)).toBe(0);
    expect(differenceAmountOf(300, null, 160, 480)).toBe(0);
  });
});

describe('differenceHoursOf', () => {
  it('差价金额再按「金额 ÷ 考勤工资 × 标准日工时」折成工时', () => {
    // 差价 800 元 ÷ 300 日工资 × 8 小时 = 21.33 → 21.5
    expect(differenceHoursOf(300, 260, 160, 480)).toBe(21.5);
  });

  it('考勤工时越多，扣的工时越多（差价按天累加）', () => {
    const half = differenceHoursOf(300, 260, 80, 480);
    const full = differenceHoursOf(300, 260, 160, 480);
    expect(half).toBe(10.5);
    expect(full).toBeGreaterThan(half);
  });

  it('没有日差价就不扣', () => {
    expect(differenceHoursOf(300, 300, 160, 480)).toBe(0);
    expect(differenceHoursOf(300, 320, 160, 480)).toBe(0);
  });

  it('任一工资未填、或没有考勤工时都不扣', () => {
    expect(differenceHoursOf(null, 260, 160, 480)).toBe(0);
    expect(differenceHoursOf(300, null, 160, 480)).toBe(0);
    expect(differenceHoursOf(300, 260, 0, 480)).toBe(0);
  });
});

describe('planAttendanceDeduction', () => {
  it('最后一天干了 4 小时、要扣 5 小时：先扣光最后一天，再往前一天扣 1 小时', () => {
    const plan = planAttendanceDeduction([{ kind: 'amount', hours: 5 }], [
      { workDate: '2026-10-29', hours: 8 },
      { workDate: '2026-10-30', hours: 4 },
    ]);

    expect(plan.startDate).toBe('2026-10-30');
    expect(plan.entries).toEqual([
      { workDate: '2026-10-30', kind: 'amount', hours: 4 },
      { workDate: '2026-10-29', kind: 'amount', hours: 1 },
    ]);
    expect(plan.deductedHours).toBe(5);
    expect(plan.unallocatedHours).toBe(0);
  });

  it('离职当天的加班也参与扣工时', () => {
    const plan = planAttendanceDeduction([{ kind: 'amount', hours: 5 }], [
      { workDate: '2026-10-29', hours: 8 },
      { workDate: '2026-10-30', hours: 6 },
    ]);

    expect(plan.entries).toEqual([{ workDate: '2026-10-30', kind: 'amount', hours: 5 }]);
  });

  it('跳过没有工时的日子（周末 / 请假），只在前一个有考勤的日子扣', () => {
    const plan = planAttendanceDeduction([{ kind: 'amount', hours: 5 }], [
      { workDate: '2026-10-23', hours: 8 },
      { workDate: '2026-10-26', hours: 4 },
      { workDate: '2026-10-27', hours: 0 },
    ]);

    expect(plan.entries).toEqual([
      { workDate: '2026-10-26', kind: 'amount', hours: 4 },
      { workDate: '2026-10-23', kind: 'amount', hours: 1 },
    ]);
  });

  it('考勤天数全扣光也扣不完时，余下的记成未扣', () => {
    const plan = planAttendanceDeduction([{ kind: 'amount', hours: 10 }], [
      { workDate: '2026-10-30', hours: 4 },
      { workDate: '2026-10-29', hours: 3 },
    ]);

    expect(plan.deductedHours).toBe(7);
    expect(plan.unallocatedHours).toBe(3);
  });

  it('两条线共用额度池：先扣金额，再扣差价，同一天可以两种颜色', () => {
    const plan = planAttendanceDeduction(
      [
        { kind: 'amount', hours: 2 },
        { kind: 'difference', hours: 2 },
      ],
      [{ workDate: '2026-10-30', hours: 7 }],
    );

    expect(plan.entries).toEqual([
      { workDate: '2026-10-30', kind: 'amount', hours: 2 },
      { workDate: '2026-10-30', kind: 'difference', hours: 2 },
    ]);
    expect(plan.amountHours).toBe(2);
    expect(plan.differenceHours).toBe(2);
    expect(plan.deductedHours).toBe(4);
  });

  it('没有任何考勤天时全记未扣', () => {
    const plan = planAttendanceDeduction([{ kind: 'amount', hours: 2 }], []);
    expect(plan.startDate).toBeNull();
    expect(plan.entries).toEqual([]);
    expect(plan.unallocatedHours).toBe(2);
  });
});
