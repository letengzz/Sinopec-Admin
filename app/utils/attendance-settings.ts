/**
 * 考勤判定规则的页面级设置：默认值 / 归一 / 存储键。
 *
 * 为什么单独成文件：考勤页和工资页都要用同一份规则算工时。规则若各存一份，
 * 「日历上是 8 小时、工资表按 7.5 小时发」这种事迟早会发生 —— 工资页直接读写
 * 考勤页的那个存储键，两边永远看到同一个口径。
 */

export type TimeRuleKey = 'morningStart' | 'morningEnd' | 'afternoonStart' | 'afternoonEnd';

export interface TimeRule {
  key: TimeRuleKey;
  time: string;
  /** 允许迟到分钟数：晚于该时间多久才算异常。 */
  late: number;
  /** 允许早退分钟数：早于该时间多久才算异常。 */
  early: number;
}

export interface AttendanceSettings {
  rules: TimeRule[];
  /** 只有一次打卡是否算有效打卡（勾选按半天算） */
  singlePunchCounts: boolean;
  /** 缺「上午下班 + 下午上班」是否算一天 */
  missingMiddleCounts: boolean;
  /** 只有「上午下班 + 下午上班」是否算打卡（勾选按半天算） */
  middleOnlyCounts: boolean;
  /** 加班晚走（比下班时间晚半小时以上）是否也算一天 */
  lateStayCounts: boolean;
  /** 离职人员扣除金额：给离职的人填一笔钱，按日工资折成工时扣掉 */
  deductAmount: boolean;
}

/** 考勤规则在浏览器里的存储键。工资页复用同一个键，工时口径两页一致。 */
export const ATTENDANCE_SETTINGS_KEY = 'nomi-attendance-settings';

export function createDefaultSettings(): AttendanceSettings {
  return {
    rules: [
      { key: 'morningStart', time: '08:30', late: 10, early: 0 },
      { key: 'morningEnd', time: '12:00', late: 0, early: 10 },
      { key: 'afternoonStart', time: '13:30', late: 10, early: 0 },
      { key: 'afternoonEnd', time: '18:00', late: 0, early: 15 },
    ],
    singlePunchCounts: false,
    missingMiddleCounts: false,
    middleOnlyCounts: false,
    lateStayCounts: true,
    deductAmount: false,
  };
}

export function cloneSettings(source: AttendanceSettings): AttendanceSettings {
  return { ...source, rules: source.rules.map((rule) => ({ ...rule })) };
}

/** 老版本本地偏好里没有新勾选项，读出来时用默认值补齐。 */
export function normalizeSettings(
  source: Partial<AttendanceSettings> | null | undefined,
): AttendanceSettings {
  const defaults = createDefaultSettings();
  return {
    rules: source?.rules?.length ? source.rules.map((rule) => ({ ...rule })) : defaults.rules,
    singlePunchCounts: source?.singlePunchCounts ?? defaults.singlePunchCounts,
    missingMiddleCounts: source?.missingMiddleCounts ?? defaults.missingMiddleCounts,
    middleOnlyCounts: source?.middleOnlyCounts ?? defaults.middleOnlyCounts,
    lateStayCounts: source?.lateStayCounts ?? defaults.lateStayCounts,
    deductAmount: source?.deductAmount ?? defaults.deductAmount,
  };
}
