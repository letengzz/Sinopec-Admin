/**
 * 离职扣除：把「要扣多少钱」折算成「扣几个小时」，并从最后一天考勤日往前分摊。
 *
 * 为什么工资要按工时扣：这里的日工资（考勤工资 / 实际工资）是**日**薪，工资表算的是
 * 「工时 × 时薪」，所以一笔罚款不能直接从金额里减，必须换算成工时、落到具体某几天上，
 * 导出考勤表时才对得上。
 *
 * 两条扣除线：
 *   · 扣金额：管理员填一笔钱（罚款、工具费……），按 `金额 ÷ 考勤工资 × 标准日工时` 折工时；
 *   · 扣差价：日差价 = 考勤工资 − 实际工资，差价金额 = 日差价 × 考勤天数
 *     （考勤天数 = 考勤工时 ÷ 标准日工时），再套同一个公式折工时。
 *     差价是「按天算出来的钱」，所以必须先乘考勤天数才是总金额 —— 只拿一天的差价
 *     折工时，扣出来的量跟这个人实际出勤多久没关系。
 *
 * 取整口径：**按 0.5 小时**。4.4 → 4.5、4.6 → 4.5，都是就近取半点；不足半点按半点算，
 * 否则一笔小钱会折成 0 小时，等于没扣。
 *
 * 分摊口径：从**最后一次有工时的考勤日**开始，按天往前吃。当天工时不够就吃光这一天，
 * 剩下的从前一个考勤日接着扣（不是前一个自然日 —— 周末、请假那天没有工时可扣）。
 * 当天的加班也算可扣工时：人离职那天干了 4 小时正班 + 2 小时加班，就有 6 小时可扣。
 *
 * 两条线共用一个额度池：先扣金额、再扣差价，同一天可以既有金额又有差价，
 * 但两者加起来不会超过那天记的工时。
 */
import { toMinutes, type AttendanceRuleSettings } from './attendance';

/** 两种扣除：金额（手填一笔钱）/ 差价（考勤工资 − 实际工资，按考勤天数累成金额）。 */
export type AttendanceDeductionKind = 'amount' | 'difference';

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

/**
 * 差价金额（元）：`(考勤工资 − 实际工资) × 考勤天数`。
 *
 * 考勤工资与实际工资都是**日**薪，所以差价也是「每天差多少」，要乘上考勤天数才是
 * 整笔差额；考勤天数是拿考勤工时除标准日工时得来的（20 天 × 8 小时 = 160 小时 → 20 天）。
 *
 * 实际工资高于考勤工资时不产生差价（负数不是「补工时」），缺任一日工资也不扣。
 */
export function differenceAmountOf(
  attendanceWage: number | null | undefined,
  actualWage: number | null | undefined,
  attendanceHours: number,
  standardMinutes: number,
): number {
  if (!attendanceWage || !actualWage || attendanceWage <= 0 || actualWage <= 0) return 0;
  if (!Number.isFinite(attendanceHours) || attendanceHours <= 0) return 0;
  if (standardMinutes <= 0) return 0;
  const dailyDiff = attendanceWage - actualWage;
  if (dailyDiff <= 0) return 0;
  const days = attendanceHours / (standardMinutes / 60);
  return Math.round(dailyDiff * days * 100) / 100;
}

/**
 * 差价 → 扣除工时：先把日差价乘上考勤天数算成金额，再套「金额 ÷ 日工资 × 标准日工时」。
 *
 * 例：考勤工资 300、实际工资 260、考勤 160 小时（20 天）→ 差价 800 元 → 800 ÷ 300 × 8
 * ≈ 21.3 → 21.5 小时。
 */
export function differenceHoursOf(
  attendanceWage: number | null | undefined,
  actualWage: number | null | undefined,
  attendanceHours: number,
  standardMinutes: number,
): number {
  const amount = differenceAmountOf(attendanceWage, actualWage, attendanceHours, standardMinutes);
  if (amount <= 0) return 0;
  return deductionHoursOf(amount, attendanceWage, standardMinutes);
}

export interface AttendanceDeductionRequest {
  kind: AttendanceDeductionKind;
  /** 要扣的工时（小时），一般是 0.5 的整数倍 */
  hours: number;
}

/** 参与分摊的一天：`hours` 是当天可扣总量（正班工时 + 加班）。 */
export interface AttendanceDeductionDay {
  workDate: string;
  hours: number;
}

export interface AttendanceDeductionEntry {
  workDate: string;
  kind: AttendanceDeductionKind;
  /** 这一天实际扣掉的小时数（保留一位小数） */
  hours: number;
}

export interface AttendanceDeductionPlan {
  /** 从哪一天开始扣：最后一次有工时的考勤日；没有可扣的天时为 null */
  startDate: string | null;
  entries: AttendanceDeductionEntry[];
  /** 各条线实际扣掉的小时数（受可扣工时的上限约束） */
  amountHours: number;
  differenceHours: number;
  /** 两条线合计实际扣掉的小时数 */
  deductedHours: number;
  /** 请求扣除的总工时 */
  requestedHours: number;
  /** 所有考勤天都扣光了还没扣完的部分 */
  unallocatedHours: number;
}

/**
 * 把扣除请求分摊到具体日期上。
 *
 * `days` 不要求有序；只保留有工时的天，按日期从晚到早扣 —— 离职是从最后一天
 * 往前算的，越靠近离职日越先扣，剩下的才落到更早的日期。
 *
 * 同一天被两条线分着扣时会产生两条 entry（页面用两种颜色画），
 * 但额度池只有一个：`remaining` 记当天还剩多少可扣，扣完就不再给下一条线。
 */
export function planAttendanceDeduction(
  requests: readonly AttendanceDeductionRequest[],
  days: readonly AttendanceDeductionDay[],
): AttendanceDeductionPlan {
  const sorted = [...days]
    .filter((day) => day.hours > 0)
    .sort((left, right) => right.workDate.localeCompare(left.workDate));

  const remaining = new Map(sorted.map((day) => [day.workDate, Math.round(day.hours * 60)]));
  const entries: AttendanceDeductionEntry[] = [];
  const requestedHours = round1(
    requests.reduce((sum, request) => sum + Math.max(0, request.hours), 0),
  );
  let amountHours = 0;
  let differenceHours = 0;
  let unallocatedMinutes = 0;

  for (const request of requests) {
    let need = Math.round(Math.max(0, request.hours) * 60);
    if (need <= 0) continue;

    for (const day of sorted) {
      if (need <= 0) break;
      const capacity = remaining.get(day.workDate) ?? 0;
      if (capacity <= 0) continue;

      const take = Math.min(capacity, need);
      remaining.set(day.workDate, capacity - take);
      need -= take;

      // 同一天同一条线已经扣过（不会发生，但合并总比出现两个 0.0 数字好）。
      const existing = entries.find(
        (entry) => entry.workDate === day.workDate && entry.kind === request.kind,
      );
      if (existing) existing.hours = round1(existing.hours + take / 60);
      else entries.push({ workDate: day.workDate, kind: request.kind, hours: round1(take / 60) });

      if (request.kind === 'amount') amountHours += take / 60;
      else differenceHours += take / 60;
    }

    if (need > 0) unallocatedMinutes += need;
  }

  entries.sort(
    (left, right) =>
      right.workDate.localeCompare(left.workDate) || left.kind.localeCompare(right.kind),
  );

  return {
    startDate: sorted[0]?.workDate ?? null,
    entries,
    amountHours: round1(amountHours),
    differenceHours: round1(differenceHours),
    deductedHours: round1(amountHours + differenceHours),
    requestedHours,
    unallocatedHours: round1(unallocatedMinutes / 60),
  };
}
