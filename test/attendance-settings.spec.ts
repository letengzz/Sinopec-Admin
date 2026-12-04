/**
 * 按月设置的上下班时间：默认值 / 覆盖 / 剪枝 / 判定取哪一份。
 *
 * 这里钉的是「同一份偏好在不同地方算出同一个工时」的前提：
 * 页面判定、考勤导出、工资表都从 `settingsForMonth` 取当月那份规则。
 */
import { describe, expect, it } from 'vitest';
import {
  createDefaultSettings,
  hasMonthRules,
  monthKeyList,
  normalizeSettings,
  pruneMonthRules,
  rulesEqual,
  withMonthRules,
  withoutMonthRules,
  type TimeRule,
} from '../app/utils/attendance-settings';
import { judgeAttendanceDay, settingsForMonth } from '../app/utils/attendance';
import { normalizeAttendanceSettings } from '../server/utils/auth/attendance-rule-settings';

/** 8 月上班 07:30、9 月上班 07:00 的那套规则。 */
function rules(morningStart: string): TimeRule[] {
  return [
    { key: 'morningStart', time: morningStart, late: 10, early: 0 },
    { key: 'morningEnd', time: '11:30', late: 0, early: 10 },
    { key: 'afternoonStart', time: '13:00', late: 10, early: 0 },
    { key: 'afternoonEnd', time: '17:30', late: 0, early: 15 },
  ];
}

describe('settingsForMonth', () => {
  it('按月单独设置优先，其它月份用默认', () => {
    const base = createDefaultSettings();
    const settings = withMonthRules({ ...base, rules: rules('07:30') }, '2026-09', rules('07:00'));

    expect(settingsForMonth(settings, '2026-09').rules[0]?.time).toBe('07:00');
    expect(settingsForMonth(settings, '2026-08').rules[0]?.time).toBe('07:30');
    // 默认月份本身也走默认规则。
    expect(settingsForMonth(settings, '2026-10').rules[0]?.time).toBe('07:30');
  });

  it('规则条数不对的脏数据退回默认，不拿半套规则算半天', () => {
    const base = createDefaultSettings();
    const broken = {
      ...base,
      monthRules: { '2026-09': [rules('07:00')[0]!] },
    };
    expect(settingsForMonth(broken, '2026-09').rules).toHaveLength(4);
    expect(settingsForMonth(broken, '2026-09').rules[0]?.time).toBe(base.rules[0]!.time);
  });

  it('判定跟着月份走：07:20 打卡在 8 月不算迟到、9 月算迟到', () => {
    const base = createDefaultSettings();
    const settings = withMonthRules({ ...base, rules: rules('07:30') }, '2026-09', rules('07:00'));
    const punches = ['07:20', '11:30', '13:00', '17:30'];
    const isLate = (month: string): boolean =>
      judgeAttendanceDay(punches, settingsForMonth(settings, month)).notes.some(
        (note) => note.state === 'late',
      );

    // 8 月 07:30 上班：07:20 是早到。
    expect(isLate('2026-08')).toBe(false);
    // 9 月 07:00 上班：07:20 晚 20 分钟，超过 10 分钟容错。
    expect(isLate('2026-09')).toBe(true);
  });
});

describe('normalizeSettings', () => {
  it('保留按月规则，丢掉月份格式不对 / 条数不对的项', () => {
    const settings = normalizeSettings({
      ...createDefaultSettings(),
      monthRules: {
        '2026-09': rules('07:00'),
        '2026-13': rules('07:00'),
        nonsense: rules('07:00'),
        '2026-10': [rules('07:00')[0]!],
      },
    });

    expect(Object.keys(settings.monthRules)).toEqual(['2026-09']);
    expect(hasMonthRules(settings, '2026-09')).toBe(true);
    expect(hasMonthRules(settings, '2026-10')).toBe(false);
    expect(monthKeyList(settings)).toEqual(['2026-09']);
  });

  it('老偏好里没有 monthRules 时按空对象处理', () => {
    const settings = normalizeSettings({ rules: createDefaultSettings().rules });
    expect(settings.monthRules).toEqual({});
  });

  it('默认值里没有任何按月覆盖', () => {
    expect(createDefaultSettings().monthRules).toEqual({});
  });
});

describe('pruneMonthRules', () => {
  it('跟默认一模一样的月份不单独存', () => {
    const base = createDefaultSettings();
    const settings = withMonthRules(
      withMonthRules(base, '2026-08', base.rules),
      '2026-09',
      rules('07:00'),
    );
    const pruned = pruneMonthRules(settings);

    expect(Object.keys(pruned.monthRules)).toEqual(['2026-09']);
  });

  it('delete 掉某个月后回到默认', () => {
    const base = createDefaultSettings();
    const settings = withMonthRules(base, '2026-09', rules('07:00'));
    expect(settingsForMonth(withoutMonthRules(settings, '2026-09'), '2026-09').rules[0]?.time).toBe(
      base.rules[0]!.time,
    );
  });

  it('rulesEqual 认时间与两个容错分钟数', () => {
    const left = rules('07:00');
    expect(rulesEqual(left, rules('07:00'))).toBe(true);
    expect(rulesEqual(left, rules('07:30'))).toBe(false);
    expect(rulesEqual(left, [{ ...left[0]!, late: 0 }, ...left.slice(1)])).toBe(false);
  });
});

describe('服务端归一化按月规则', () => {
  it('按月的 4 条规则能透传，月份格式不对的直接丢', () => {
    const settings = normalizeAttendanceSettings({
      ...createDefaultSettings(),
      monthRules: {
        '2026-09': rules('07:00').map((rule) => ({ time: rule.time, late: rule.late, early: rule.early })),
        '9月': rules('07:00'),
      },
    });

    expect(settings.monthRules?.['2026-09']).toHaveLength(4);
    expect(settings.monthRules?.['2026-09']?.[0]?.time).toBe('07:00');
    expect(settings.monthRules?.['9月']).toBeUndefined();
  });

  it('没传 monthRules 时是空对象，导出与工资都退回默认时间', () => {
    expect(normalizeAttendanceSettings(null).monthRules).toEqual({});
    expect(normalizeAttendanceSettings({ rules: [] }).monthRules).toEqual({});
  });
});
