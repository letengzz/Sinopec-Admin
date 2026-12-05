/**
 * 考勤判定规则的页面级设置：默认值 / 归一 / 存储键。
 *
 * 为什么单独成文件：考勤页和工资页都要用同一份规则算工时。规则若各存一份，
 * 「日历上是 8 小时、工资表按 7.5 小时发」这种事迟早会发生 —— 工资页直接读写
 * 考勤页的那个存储键，两边永远看到同一个口径。
 *
 * 上下班时间可以按月单独设置（8 月 07:30 上班、9 月 07:00 上班）：`rules` 是给没有
 * 单独设置的月份共用的默认值，`monthRules` 存按月的覆盖。判定某个月时走
 * `settingsForMonth`（见 utils/attendance.ts），别直接拿整份设置去算整月工时。
 */

export type TimeRuleKey = 'morningStart' | 'morningEnd' | 'afternoonStart' | 'afternoonEnd';

/**
 * 导出分页：只作用于导出的考勤表，页面上的日历不分页。
 *
 * 一页最多排 N 个人，超出的克隆新页；-1 = 按模板一页能放几个就放几个。
 */
export const ATTENDANCE_EXPORT_PAGE_SIZE_KEY = 'nomi-attendance-export-page-size';
export const NO_PAGE_LIMIT = -1;
export const MAX_EXPORT_PAGE_SIZE = 500;

/** 每页人数归一：≤0 / 空 / 非数字都当「不分页」，其余夹到 1 ~ 500。 */
export function normalizeExportPageSize(value: unknown): number {
  if (value === null || value === undefined || value === '') return NO_PAGE_LIMIT;
  const size = Math.round(Number(value));
  if (!Number.isFinite(size) || size <= 0) return NO_PAGE_LIMIT;
  return Math.min(MAX_EXPORT_PAGE_SIZE, size);
}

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
  /** 按月单独设置的时间规则：'2026-09' → 4 条。没有的月份用 rules。 */
  monthRules: Record<string, TimeRule[]>;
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

/** 月份键：YYYY-MM。与考勤、工资接口里的 `month` 参数同一格式。 */
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
const TIME_VALUE = /^\d{2}:\d{2}$/;
const RULE_KEYS: TimeRuleKey[] = ['morningStart', 'morningEnd', 'afternoonStart', 'afternoonEnd'];

export function isMonthKey(value: unknown): value is string {
  return typeof value === 'string' && MONTH_KEY.test(value);
}

export function createDefaultSettings(): AttendanceSettings {
  return {
    rules: [
      { key: 'morningStart', time: '08:30', late: 10, early: 0 },
      { key: 'morningEnd', time: '12:00', late: 0, early: 10 },
      { key: 'afternoonStart', time: '13:30', late: 10, early: 0 },
      { key: 'afternoonEnd', time: '18:00', late: 0, early: 15 },
    ],
    monthRules: {},
    singlePunchCounts: false,
    missingMiddleCounts: false,
    middleOnlyCounts: false,
    lateStayCounts: true,
    deductAmount: false,
  };
}

export function cloneRules(rules: readonly TimeRule[]): TimeRule[] {
  return rules.map((rule) => ({ ...rule }));
}

export function cloneSettings(source: AttendanceSettings): AttendanceSettings {
  const monthRules: Record<string, TimeRule[]> = {};
  for (const [month, rules] of Object.entries(source.monthRules ?? {})) {
    monthRules[month] = cloneRules(rules);
  }
  return { ...source, rules: cloneRules(source.rules), monthRules };
}

/** 月份 → 该月单独设置的规则（没有就返回 undefined）。 */
export function monthRulesOf(
  source: Partial<AttendanceSettings> | null | undefined,
  month: string,
): TimeRule[] | undefined {
  return source?.monthRules?.[month];
}

export function hasMonthRules(
  source: Partial<AttendanceSettings> | null | undefined,
  month: string,
): boolean {
  return Boolean(monthRulesOf(source, month)?.length);
}

/** 写入某个月的规则（不影响默认值）。 */
export function withMonthRules(
  source: AttendanceSettings,
  month: string,
  rules: readonly TimeRule[],
): AttendanceSettings {
  return { ...source, monthRules: { ...source.monthRules, [month]: cloneRules(rules) } };
}

/** 删掉某个月的单独设置，让这个月回到默认值。 */
export function withoutMonthRules(source: AttendanceSettings, month: string): AttendanceSettings {
  const monthRules = Object.fromEntries(
    Object.entries(source.monthRules ?? {}).filter(([key]) => key !== month),
  ) as Record<string, TimeRule[]>;
  return { ...source, monthRules };
}

/** 已经有单独设置的月份（升序），设置抽屉里列出来提醒「哪几个月不一样」。 */
export function monthKeyList(source: Partial<AttendanceSettings> | null | undefined): string[] {
  return Object.keys(source?.monthRules ?? {})
    .filter((month) => isMonthKey(month))
    .sort();
}

/**
 * 两条规则是否完全一致（时间 + 两个容错分钟数）。
 *
 * 用来在保存时剪掉「跟默认一模一样」的月份：用户点开某个月只是看了看，
 * 不该在偏好里留下一条看不出差别的记录。
 */
export function rulesEqual(left: readonly TimeRule[], right: readonly TimeRule[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((rule, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      rule.time === other.time &&
      rule.late === other.late &&
      rule.early === other.early
    );
  });
}

/** 保存前剪枝：与默认值一致的月份不单独存。 */
export function pruneMonthRules(source: AttendanceSettings): AttendanceSettings {
  const monthRules: Record<string, TimeRule[]> = {};
  for (const [month, rules] of Object.entries(source.monthRules ?? {})) {
    if (!isMonthKey(month)) continue;
    if (rulesEqual(rules, source.rules)) continue;
    monthRules[month] = cloneRules(rules);
  }
  return { ...source, monthRules };
}

function normalizeRule(
  rule: Partial<TimeRule> | undefined,
  fallback: TimeRule,
  index: number,
): TimeRule {
  const time =
    typeof rule?.time === 'string' && TIME_VALUE.test(rule.time) ? rule.time : fallback.time;
  const late = Number(rule?.late);
  const early = Number(rule?.early);
  return {
    key: RULE_KEYS[index] ?? fallback.key,
    time,
    late: Number.isFinite(late) && late >= 0 ? Math.min(Math.round(late), 240) : fallback.late,
    early: Number.isFinite(early) && early >= 0 ? Math.min(Math.round(early), 240) : fallback.early,
  };
}

/** 4 条规则归一；数量不对时整份丢掉（返回 null），不拿半套规则去算工时。 */
function normalizeRuleSet(input: unknown, fallback: readonly TimeRule[]): TimeRule[] | null {
  if (!Array.isArray(input) || input.length !== fallback.length) return null;
  return fallback.map((rule, index) =>
    normalizeRule(input[index] as Partial<TimeRule> | undefined, rule, index),
  );
}

/** 老版本本地偏好里没有新勾选项，读出来时用默认值补齐。 */
export function normalizeSettings(
  source: Partial<AttendanceSettings> | null | undefined,
): AttendanceSettings {
  const defaults = createDefaultSettings();
  const rules = normalizeRuleSet(source?.rules, defaults.rules) ?? defaults.rules;

  const monthRules: Record<string, TimeRule[]> = {};
  const rawMonths = (source?.monthRules ?? {}) as Record<string, unknown>;
  for (const [month, value] of Object.entries(rawMonths)) {
    if (!isMonthKey(month)) continue;
    // 按月的规则套用这套规则自己的时间（它没写的项退回默认，而不是退回别的月份）。
    const normalized = normalizeRuleSet(value, rules);
    if (normalized) monthRules[month] = normalized;
  }

  return {
    rules,
    monthRules,
    singlePunchCounts: source?.singlePunchCounts ?? defaults.singlePunchCounts,
    missingMiddleCounts: source?.missingMiddleCounts ?? defaults.missingMiddleCounts,
    middleOnlyCounts: source?.middleOnlyCounts ?? defaults.middleOnlyCounts,
    lateStayCounts: source?.lateStayCounts ?? defaults.lateStayCounts,
    deductAmount: source?.deductAmount ?? defaults.deductAmount,
  };
}
