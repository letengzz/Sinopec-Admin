/**
 * 考勤判定规则的服务端归一。
 *
 * 规则存在浏览器里（考勤页 / 工资页共用同一个本地存储键），每个请求都可能带一份
 * 被改坏的 JSON 上来：这里逐项校验，坏了就退回默认值 —— 一份脏偏好不该让工资
 * 列表 500，更不能让它把工时算成另一个数。
 *
 * 默认值与 app/utils/attendance-settings.ts 保持一致：同一份数据在页面、考勤导出表、
 * 工资表里必须得出同一个工时。
 */
import { standardWorkMinutes } from '../../../app/utils/attendance-deduction';
import type { AttendanceRuleSettings } from '../../../app/utils/attendance';

export const DEFAULT_ATTENDANCE_RULES: AttendanceRuleSettings = {
  rules: [
    { time: '08:30', late: 10, early: 0 },
    { time: '12:00', late: 0, early: 10 },
    { time: '13:30', late: 10, early: 0 },
    { time: '18:00', late: 0, early: 15 },
  ],
  singlePunchCounts: false,
  missingMiddleCounts: false,
  middleOnlyCounts: false,
  lateStayCounts: true,
  // 与页面默认值一致：默认不扣。勾选后导出考勤表才会把离职扣除的工时去掉。
  deductAmount: false,
  // 没有按月单独设置的月份一律用上面这套时间。
  monthRules: {},
};

function normalizeTime(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^\d{2}:\d{2}$/.test(value) ? value : fallback;
}

function normalizeMinutes(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.min(Math.round(num), 240);
}

/** 月份键：YYYY-MM，与 `attendance_day.work_date` 的前 7 位同一格式。 */
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * 按月的 4 条时间规则：键不是 YYYY-MM、条数不是 4 的一律丢掉。
 *
 * 丢而不是补默认：某个月少写了一条，补出来的半套规则会让那个月算出一堆半天，
 * 不如退回默认时间 —— 至少那是用户自己配过的一份完整规则。
 */
function normalizeMonthRules(
  input: unknown,
  fallback: AttendanceRuleSettings['rules'],
): Record<string, Array<{ time: string; late: number; early: number }>> {
  const out: Record<string, Array<{ time: string; late: number; early: number }>> = {};
  if (!input || typeof input !== 'object') return out;

  for (const [month, value] of Object.entries(input as Record<string, unknown>)) {
    if (!MONTH_KEY.test(month) || !Array.isArray(value) || value.length !== fallback.length) {
      continue;
    }
    out[month] = fallback.map((base, index) => {
      const rule = value[index] as
        | Partial<{ time: unknown; late: unknown; early: unknown }>
        | undefined;
      return {
        time: normalizeTime(rule?.time, base.time),
        late: normalizeMinutes(rule?.late ?? base.late),
        early: normalizeMinutes(rule?.early ?? base.early),
      };
    });
  }
  return out;
}

/** 设置来自浏览器 localStorage，不能直接信任：逐项校验，坏了就退回默认。 */
export function normalizeAttendanceSettings(input: unknown): AttendanceRuleSettings {
  const raw = (input ?? {}) as Partial<AttendanceRuleSettings>;
  const rules = Array.isArray(raw.rules) ? raw.rules : [];
  const normalizedRules = DEFAULT_ATTENDANCE_RULES.rules.map((fallback, index) => {
    const rule = rules[index] as Partial<{ time: unknown; late: unknown; early: unknown }> | undefined;
    return {
      time: normalizeTime(rule?.time, fallback.time),
      late: normalizeMinutes(rule?.late ?? fallback.late),
      early: normalizeMinutes(rule?.early ?? fallback.early),
    };
  });

  return {
    rules: normalizedRules,
    // 按月的规则以「归一后的默认时间」为兜底：单独设置里少写的项跟默认走。
    monthRules: normalizeMonthRules(raw.monthRules, normalizedRules),
    singlePunchCounts: Boolean(raw.singlePunchCounts),
    missingMiddleCounts: Boolean(raw.missingMiddleCounts),
    middleOnlyCounts: Boolean(raw.middleOnlyCounts),
    // 新加的开关：老版本前端不会传这个键，缺省按「开启」处理，和页面默认值保持一致，
    // 否则同一份数据在页面和导出表里会差出一个「一天 / 半天」。
    lateStayCounts: raw.lateStayCounts === undefined ? true : Boolean(raw.lateStayCounts),
    // 老版本前端同样不传这一位，缺省按页面默认值「不扣」；勾选了才在导出时扣工时。
    deductAmount: raw.deductAmount === undefined ? false : Boolean(raw.deductAmount),
  };
}

/**
 * 标准日工时（小时）：上午段 + 下午段，用于「工时 → 工日」的折算。
 *
 * 设置被改坏（下班早于上班）时 `standardWorkMinutes` 会退回 8 小时，这里只负责
 * 换成小时并挡住 0 —— 除数是 0 会把整张工资表算成 Infinity。
 */
export function standardDayHoursOf(settings: AttendanceRuleSettings): number {
  return Math.max(1, standardWorkMinutes(settings) / 60);
}

/**
 * 把前端传上来的设置（可能是 JSON 字符串，也可能是对象）解析成规则。
 *
 * 列表接口走 GET，设置只能塞在 query 里，所以先过一层 JSON.parse；解析失败按
 * 「没传」处理，而不是报错。
 */
export function parseAttendanceSettings(input: unknown): AttendanceRuleSettings {
  if (typeof input === 'string') {
    if (!input.trim()) return normalizeAttendanceSettings(null);
    try {
      return normalizeAttendanceSettings(JSON.parse(input));
    } catch {
      return normalizeAttendanceSettings(null);
    }
  }
  return normalizeAttendanceSettings(input);
}
