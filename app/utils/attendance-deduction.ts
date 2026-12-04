/**
 * 离职扣除：把「要扣多少钱」折算成「扣几个小时」，并从最后一天考勤日往前分摊。
 *
 * 为什么工资要按工时扣：这里的日工资（考勤工资）是**日**薪，工资表算的是
 * 「工时 × 时薪」，所以一笔罚款不能直接从金额里减，必须换算成工时、落到具体某几天上，
 * 导出考勤表时才对得上。
 *
 * 取整口径：**按 0.5 小时**。4.4 → 4.5、4.6 → 4.5，都是就近取半点；不足半点按半点算，
 * 否则一笔小钱会折成 0 小时，等于没扣。
 *
 * 分摊口径：从**最后一次有工时的考勤日**开始，按天往前吃。当天工时不够就吃光这一天，
 * 剩下的从前一个考勤日接着扣（不是前一个自然日 —— 周末、请假那天没有工时可扣）。
 * 当天的加班也算可扣工时：人离职那天干了 4 小时正班 + 2 小时加班，就有 6 小时可扣。
 */
import { toMinutes, type AttendanceRuleSettings } from './attendance';

/** 扣除记账的最小粒度（小时）：所有扣除工时都是它的整数倍。 */
export const DEDUCTION_STEP_HOURS = 0.5;

/**
 * 标准日工时（分钟）：上午段 + 下午段，不含加班。
 *
 * 设置里的时间被改坏（下班早于上班）时退回 8 小时，避免整笔扣除变成 0。
 */
export function standardWorkMinutes(settings: AttendanceRuleSettings): number {
  const anchors = settings.rules.map((rule) => toMinutes(rule.time));
  const morning = Math.max(0, (anchors[1] ?? 0) - (anchors[0] ?? 0));
  const afternoon = Math.max(0, (anchors[3] ?? 0) - (anchors[2] ?? 0));
  const total = morning + afternoon;
  return total > 0 ? total : 480;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 扣除工时取整：就近到 0.5 小时，最少 0.5。
 *
 * 4.4 与 4.6 都记 4.5 —— 半个小时的粒度是为了和加班记账保持一致，
 * 工资表只认整点、半点。
 */
export function roundDeductionHours(hours: number): number {
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  const half = Math.round(hours * 2) / 2;
  return round1(Math.max(DEDUCTION_STEP_HOURS, half));
}

/**
 * 金额 → 扣除工时（小时）：金额 ÷ 日工资 × 标准日工时。
 *
 * 例：扣 100 元、日工资 200、标准日工时 8 小时 → 0.5 天 → 4 小时。
 * 任一参数缺失（日工资没填）都返回 0：没有日工资就换不出工时，宁可先不扣。
 */
export function deductionHoursOf(
  amount: number | null | undefined,
  dailyWage: number | null | undefined,
  standardMinutes: number,
): number {
  if (!amount || !dailyWage || amount <= 0 || dailyWage <= 0 || standardMinutes <= 0) return 0;
  return roundDeductionHours((amount / dailyWage) * (standardMinutes / 60));
}

/** 参与分摊的一天：`hours` 是当天可扣总量（正班工时 + 加班）。 */
export interface AttendanceDeductionDay {
  workDate: string;
  hours: number;
}

export interface AttendanceDeductionEntry {
  workDate: string;
  /** 这一天实际扣掉的小时数（保留一位小数） */
  hours: number;
}

export interface AttendanceDeductionPlan {
  /** 从哪一天开始扣：最后一次有工时的考勤日；没有可扣的天时为 null */
  startDate: string | null;
  entries: AttendanceDeductionEntry[];
  /** 实际扣掉的工时（受可扣工时的上限约束） */
  deductedHours: number;
  /** 请求扣除的总工时 */
  requestedHours: number;
  /** 所有考勤天都扣光了还没扣完的部分 */
  unallocatedHours: number;
}

/**
 * 把要扣的工时分摊到具体日期上。
 *
 * `days` 不要求有序；只保留有工时的天，按日期从晚到早扣 —— 离职是从最后一天
 * 往前算的，越靠近离职日越先扣，剩下的才落到更早的日期。
 */
export function planAttendanceDeduction(
  requestedHours: number,
  days: readonly AttendanceDeductionDay[],
): AttendanceDeductionPlan {
  const sorted = [...days]
    .filter((day) => day.hours > 0)
    .sort((left, right) => right.workDate.localeCompare(left.workDate));

  const remaining = new Map(sorted.map((day) => [day.workDate, Math.round(day.hours * 60)]));
  const entries: AttendanceDeductionEntry[] = [];
  let need = Math.round(Math.max(0, Number.isFinite(requestedHours) ? requestedHours : 0) * 60);
  const requested = need;
  let taken = 0;

  for (const day of sorted) {
    if (need <= 0) break;
    const capacity = remaining.get(day.workDate) ?? 0;
    if (capacity <= 0) continue;

    const take = Math.min(capacity, need);
    remaining.set(day.workDate, capacity - take);
    need -= take;
    taken += take;
    entries.push({ workDate: day.workDate, hours: round1(take / 60) });
  }

  return {
    startDate: sorted[0]?.workDate ?? null,
    entries,
    // 按分钟累计再换小时：逐条四舍五入会在跨好几天时把总数算歪。
    deductedHours: round1(taken / 60),
    requestedHours: round1(requested / 60),
    unallocatedHours: round1(need / 60),
  };
}

/**
 * 把扣除工时落到「某个月」的每日格子上：正班先扣，正班不够再吃当天的加班。
 *
 * 为什么先扣正班：这笔钱是按「金额 ÷ 日工资 × 标准日工时」折成工时的，折的就是
 * **正班时薪**。先吃加班等于按加班价扣钱，扣出来的金额会对不上填进去的那笔。
 *
 * 只处理 `month` 内的日期：跨月分摊的其它天由各自月份的导出去承担，
 * 日历、导出表、工资表三处才可能对同一笔扣除得出同一个数。
 *
 * `target.hours` / `target.overtime` 会被就地改写（下标 0 = 1 号）。
 */
export function applyDeductionToMonth(
  target: { hours: number[]; overtime: number[] },
  month: string,
  entries: readonly AttendanceDeductionEntry[],
): void {
  for (const entry of entries) {
    if (!entry.workDate.startsWith(`${month}-`)) continue;
    const index = Number(entry.workDate.slice(8, 10)) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= target.hours.length) continue;

    let rest = entry.hours;
    const regular = target.hours[index] ?? 0;
    const fromRegular = Math.min(regular, rest);
    target.hours[index] = round1(regular - fromRegular);
    rest = round1(rest - fromRegular);

    if (rest > 0) {
      const overtime = target.overtime[index] ?? 0;
      target.overtime[index] = round1(overtime - Math.min(overtime, rest));
    }
  }
}
