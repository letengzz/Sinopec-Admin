/**
 * 考勤日判定：把「当天几次打卡」按当前设置折算成一天的状态与工时。
 *
 * 抽成纯函数是因为这里的组合特别多（0/1/2/3/4 次打卡 × 迟到 × 早退 × 三个勾选项），
 * 放在页面里只能靠人肉点日历验证，抽出来才能用单测把每种组合钉死。
 *
 * 判定口径：
 *   0 次                    → 缺卡
 *   1 次                    → 默认缺卡；`singlePunchCounts` 打开按半天
 *   上班 + 下班都在         → 中间两段齐全算一天；缺中间两段看 `missingMiddleCounts`
 *   只有中间两段            → `middleOnlyCounts` 打开按半天，否则缺卡
 *   缺上班或下班任一端      → 半天
 * 迟到 / 早退只在「算一天」的结论上生效；半天优先，避免半勤被迟到覆盖。
 *
 * 工时口径（跟着打卡记录算，和状态判定相互独立）：
 *   上午段 = 上午上班打卡 → 上午下班打卡，下午段 = 下午上班打卡 → 下午下班打卡，
 *   每段**按标准时长封顶**。封顶是为了不让「早到半小时」把工时虚增成 8.5 小时 ——
 *   早到属于加班范畴，不该混进日常工时。午休天然被两段之间的间隔排除。
 *
 * 加班口径：下午下班之后的时长**按半小时记账**，零头由两个容错决定抹还是补
 * （零头在「允许迟到」内抹掉，距下一个半点在「允许早退」内补满）。
 */

export type AttendanceDayStatus = 'normal' | 'late' | 'early' | 'half' | 'missing';

/** 四条规则的下标：0 上午上班、1 上午下班、2 下午上班、3 下午下班。 */
export type AttendanceAnchor = 0 | 1 | 2 | 3;

export interface AttendanceTimeRule {
  /** HH:mm */
  time: string;
  /** 允许迟到分钟数 */
  late: number;
  /** 允许早退分钟数 */
  early: number;
}

export interface AttendanceRuleSettings {
  /** 顺序固定：上午上班、上午下班、下午上班、下午下班 */
  rules: readonly AttendanceTimeRule[];
  singlePunchCounts: boolean;
  missingMiddleCounts: boolean;
  middleOnlyCounts: boolean;
}

/** 单次打卡的偏差：上班看迟到、下班看早退，容错内算正常。 */
export interface AttendancePunchNote {
  time: string;
  anchor: AttendanceAnchor;
  state: 'ok' | 'late' | 'early';
  /** 与标准时间的偏差分钟数；容错范围内也如实返回，方便页面解释 */
  offset: number;
}

/** 参与工时计算的一段：半天按上下班配对，`full` 是缺中间两段时的整天兜底。 */
export interface AttendanceHalfDay {
  key: 'morning' | 'afternoon' | 'full';
  start: string;
  end: string;
  /** 该段有效工时（分钟），已按标准时长封顶 */
  minutes: number;
}

/** 加班：下班时间之后的时长按半小时记账，区间终点是折算后的时间。 */
export interface AttendanceOvertime {
  /** 折算后的加班区间：起点是下午下班时间，终点是半小时对齐后的时间 */
  start: string;
  end: string;
  /** 当天最后一次打卡（折算依据，详情里展示） */
  actual: string;
  /** 折算后的加班分钟数，一定是 30 的倍数 */
  minutes: number;
  /** 加班小时数（保留一位小数） */
  hours: number;
}

/**
 * 加班零头取整（返回 30 的倍数分钟数），两个容错各管一个方向：
 *   - 零头 ≤ 允许迟到分钟      → 抹掉（19:40、迟到容错 20 → 记到 19:30）
 *   - 距下一个半点 ≤ 允许早退分钟 → 补满（19:54、早退容错 15 → 记到 20:00）
 *   - 两个都不覆盖            → 四舍五入到最近的半点，不足半小时不计。
 */
export function roundOvertimeMinutes(raw: number, late: number, early: number): number {
  if (raw <= 0) return 0;
  const remainder = raw % 30;
  if (remainder === 0) return raw;
  const down = raw - remainder;
  const up = down + 30;
  const gapToUp = 30 - remainder;
  if (remainder <= late) return down;
  if (gapToUp <= early) return up;
  return remainder < 15 ? down : up;
}

export interface AttendanceDayVerdict {
  status: AttendanceDayStatus;
  checkIn: string;
  checkOut: string;
  punches: string[];
  notes: AttendancePunchNote[];
  halves: AttendanceHalfDay[];
  /** 当天有效工时（小时，保留一位小数） */
  hours: number;
  /** 没有加班就是 null；工时与加班分开算，工时按标准封顶、加班单独累计 */
  overtime: AttendanceOvertime | null;
}

/** 人工填的时长；null 表示这一项仍按打卡自动计算。 */
export interface AttendanceManualOverride {
  hours: number | null;
  overtime: number | null;
}

export interface AttendanceResolvedHours {
  /** 最终展示的工时：有人工值就用人工作值 */
  hours: number;
  /** 最终展示的加班时长，没有加班是 0 */
  overtime: number;
  hoursManual: boolean;
  overtimeManual: boolean;
}

/**
 * 把人工值套到判定结果上。
 *
 * 判定结果本身不改：工时构成、打卡记录、状态都还是按打卡算出来的，只有「最终
 * 记多少小时」这一层被人工作值覆盖，页面再另外标出哪一项是手动改的。
 */
export function resolveDayHours(
  verdict: AttendanceDayVerdict,
  override?: AttendanceManualOverride | null,
): AttendanceResolvedHours {
  const hours = override?.hours ?? verdict.hours;
  const overtime = override?.overtime ?? verdict.overtime?.hours ?? 0;
  return {
    hours,
    overtime,
    hoursManual: override?.hours !== null && override?.hours !== undefined,
    overtimeManual: override?.overtime !== null && override?.overtime !== undefined,
  };
}

/** 批量改时长时的一行：这一天的自动值（按打卡算）与当前生效值（可能已带人工值）。 */
export interface AttendanceBatchCandidate {
  workDate: string;
  autoHours: number;
  autoOvertime: number;
  hours: number;
  overtime: number;
}

/** 批量提交的一条：null 表示这一项回到「按打卡自动计算」。 */
export interface AttendanceBatchItem {
  workDate: string;
  hours: number | null;
  overtime: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 从批量弹窗的草稿里挑出真正要写库的天。
 *
 * 三条口径，和单日详情弹窗保持一致：
 *   1. 没动过（目标值等于当前生效值）的天不提交 —— 一个月三十来行，只写改过的；
 *   2. 草稿留空 = 回到自动：目标值取当天按打卡算出来的数；
 *   3. 目标值和自动值一样时存 null，避免「手动」标记常挂在明细上。
 */
export function buildAttendanceBatchItems(
  candidates: readonly AttendanceBatchCandidate[],
  drafts: ReadonlyMap<string, AttendanceManualOverride>,
): AttendanceBatchItem[] {
  const items: AttendanceBatchItem[] = [];
  for (const candidate of candidates) {
    const draft = drafts.get(candidate.workDate);
    if (!draft) continue;

    const autoHours = round1(candidate.autoHours);
    const autoOvertime = round1(candidate.autoOvertime);
    const targetHours = draft.hours === null ? autoHours : round1(draft.hours);
    const targetOvertime = draft.overtime === null ? autoOvertime : round1(draft.overtime);

    const unchanged =
      Math.abs(targetHours - round1(candidate.hours)) < 0.05 &&
      Math.abs(targetOvertime - round1(candidate.overtime)) < 0.05;
    if (unchanged) continue;

    items.push({
      workDate: candidate.workDate,
      hours: Math.abs(targetHours - autoHours) < 0.05 ? null : targetHours,
      overtime: Math.abs(targetOvertime - autoOvertime) < 0.05 ? null : targetOvertime,
    });
  }
  return items;
}

export function toMinutes(time: string): number {
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return hour * 60 + minute;
}

/** 分钟数还原成 HH:mm，用于把加班起算点显示在详情里。 */
export function fromMinutes(minutes: number): string {
  const hour = Math.floor(minutes / 60) % 24;
  const minute = minutes % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * 落在哪一段：用相邻锚点时间的中间值切区间。
 * 「11:31 算上午下班还是上午上班」不靠人肉抠分钟 —— 它落在上午上班与上午下班
 * 中点的右边，就归上午下班。
 */
export function anchorIndexOf(minutes: number, anchors: readonly number[]): number {
  for (let index = 0; index < anchors.length - 1; index += 1) {
    if (minutes < (anchors[index]! + anchors[index + 1]!) / 2) return index;
  }
  return anchors.length - 1;
}

/** 分钟数折小时：6 分钟 = 0.1 小时，四舍五入到一位小数。 */
export function toHours(minutes: number): number {
  return Math.round(minutes / 6) / 10;
}

/** 逐次打卡标注所属时段与偏差，供详情弹窗逐条展示。 */
export function annotatePunches(
  punches: readonly string[],
  settings: AttendanceRuleSettings,
): AttendancePunchNote[] {
  const anchors = settings.rules.map((rule) => toMinutes(rule.time));
  return [...punches].sort().map((time) => {
    const anchor = anchorIndexOf(toMinutes(time), anchors) as AttendanceAnchor;
    const rule = settings.rules[anchor]!;
    // 0 / 2 是上班（怕迟到），1 / 3 是下班（怕早退）。
    const isStart = anchor === 0 || anchor === 2;
    const offset = isStart
      ? toMinutes(time) - anchors[anchor]!
      : anchors[anchor]! - toMinutes(time);
    const tolerance = isStart ? rule.late : rule.early;
    const state = offset > tolerance ? (isStart ? 'late' : 'early') : 'ok';
    return { time, anchor, state, offset };
  });
}

/**
 * 按段计算工时。缺任意一端的半段不计工时（没有上班或下班打卡就无从计算在岗时长），
 * 只有「首末两端都在、中间两段缺失」时按整天兜底。
 */
export function buildHalves(
  punches: readonly string[],
  settings: AttendanceRuleSettings,
): AttendanceHalfDay[] {
  const anchors = settings.rules.map((rule) => toMinutes(rule.time));
  const groups = new Map<number, string[]>();
  for (const time of [...punches].sort()) {
    const anchor = anchorIndexOf(toMinutes(time), anchors);
    const list = groups.get(anchor) ?? [];
    list.push(time);
    groups.set(anchor, list);
  }

  const morningStandard = Math.max(0, anchors[1]! - anchors[0]!);
  const afternoonStandard = Math.max(0, anchors[3]! - anchors[2]!);
  const halves: AttendanceHalfDay[] = [];

  const pair = (
    startAnchor: number,
    endAnchor: number,
    key: AttendanceHalfDay['key'],
    standard: number,
  ): void => {
    const starts = groups.get(startAnchor);
    const ends = groups.get(endAnchor);
    if (!starts?.length || !ends?.length) return;
    // 上班取该段最早一次，下班取最晚一次：中间重复刷脸不影响边界。
    const start = starts[0]!;
    const end = ends[ends.length - 1]!;
    const minutes = Math.min(Math.max(toMinutes(end) - toMinutes(start), 0), standard);
    halves.push({ key, start, end, minutes });
  };

  pair(0, 1, 'morning', morningStandard);
  pair(2, 3, 'afternoon', afternoonStandard);

  // 只有上班和下班两次打卡：按「首末时长 − 午休」补算一整天，
  // 否则勾选了「缺中午也算一天」时会出现状态正常但工时 0 的矛盾。
  if (halves.length === 0 && groups.has(0) && groups.has(3)) {
    const start = groups.get(0)![0]!;
    const ends = groups.get(3)!;
    const end = ends[ends.length - 1]!;
    const lunch = Math.max(0, anchors[2]! - anchors[1]!);
    const standard = morningStandard + afternoonStandard;
    const minutes = Math.min(Math.max(toMinutes(end) - toMinutes(start) - lunch, 0), standard);
    halves.push({ key: 'full', start, end, minutes });
  }

  return halves;
}

/**
 * 加班：从下午下班时间算到最后一次打卡，再按半小时记账。
 * 单次打卡不参与（由调用方决定），因为分不清是只打了上班卡还是只打了下班卡。
 */
export function buildOvertime(
  checkOut: string,
  offWork: number,
  late: number,
  early: number,
): AttendanceOvertime | null {
  const minutes = roundOvertimeMinutes(toMinutes(checkOut) - offWork, late, early);
  if (minutes <= 0) return null;
  return {
    start: fromMinutes(offWork),
    end: fromMinutes(offWork + minutes),
    actual: checkOut,
    minutes,
    hours: toHours(minutes),
  };
}

export function judgeAttendanceDay(
  punches: readonly string[],
  settings: AttendanceRuleSettings,
): AttendanceDayVerdict {
  if (punches.length === 0) {
    return {
      status: 'missing',
      checkIn: '',
      checkOut: '',
      punches: [],
      notes: [],
      halves: [],
      hours: 0,
      overtime: null,
    };
  }

  const sorted = [...punches].sort();
  const checkIn = sorted[0]!;
  const checkOut = sorted[sorted.length - 1]!;
  const halves = buildHalves(sorted, settings);
  const hours = toHours(halves.reduce((sum, half) => sum + half.minutes, 0));
  const rules = settings.rules;
  const anchors = rules.map((rule) => toMinutes(rule.time));
  const verdict = (
    status: AttendanceDayStatus,
    overtime: AttendanceOvertime | null = null,
  ): AttendanceDayVerdict => ({
    status,
    checkIn,
    checkOut,
    punches: sorted,
    notes: annotatePunches(sorted, settings),
    halves,
    hours,
    overtime,
  });

  // 只有一次打卡：分不清上班还是下班，状态按设置判，加班一律不给。
  if (sorted.length === 1) {
    return verdict(settings.singlePunchCounts ? 'half' : 'missing');
  }

  const hits = new Set(sorted.map((punch) => anchorIndexOf(toMinutes(punch), anchors)));
  const hasStart = hits.has(0);
  const hasMorningEnd = hits.has(1);
  const hasAfternoonStart = hits.has(2);
  const hasEnd = hits.has(3);

  // 加班与状态无关：下班时间之后还在岗的时长，按半小时记账（两个容错决定零头抹/补）。
  const overtime = buildOvertime(checkOut, anchors[3]!, rules[3]!.late, rules[3]!.early);

  const late = toMinutes(checkIn) > anchors[0]! + rules[0]!.late;
  const early = toMinutes(checkOut) < anchors[3]! - rules[3]!.early;
  const fullDayStatus = (): AttendanceDayStatus => (late ? 'late' : early ? 'early' : 'normal');

  // 上班、下班两端都有：中间两段决定是不是一整天。
  if (hasStart && hasEnd) {
    if (hasMorningEnd && hasAfternoonStart) return verdict(fullDayStatus(), overtime);
    return verdict(settings.missingMiddleCounts ? fullDayStatus() : 'half', overtime);
  }
  // 只有「上午下班 + 下午上班」：没有任何一端，勾选也只算半天。
  if (hasMorningEnd && hasAfternoonStart) {
    return verdict(settings.middleOnlyCounts ? 'half' : 'missing', overtime);
  }
  return verdict('half', overtime);
}
