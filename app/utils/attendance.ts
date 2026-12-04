/**
 * 考勤日判定：把「当天几次打卡」按当前设置折算成一天的状态与工时。
 *
 * 抽成纯函数是因为这里的组合特别多（0/1/2/3/4 次打卡 × 迟到 × 早退 × 三个勾选项），
 * 放在页面里只能靠人肉点日历验证，抽出来才能用单测把每种组合钉死。
 *
 * 判定口径：
 *   0 次                    → 缺卡
 *   1 次                    → 默认缺卡；`singlePunchCounts` 打开按半天
 *   上班 + 下班都在         → 中间两段齐全算一天；缺上午下班 / 缺下午上班 / 两段都缺，
 *                             勾了 `missingMiddleCounts` 也算一天（工时按整天补足），否则半天
 *   加班晚走                → 最后一次打卡比标准下班时间还晚半小时以上（勾了 `lateStayCounts`），
 *                             就算中间卡缺一段也按一天计 —— 人还在岗，缺的是卡不是出勤
 *   只有中间两段            → `middleOnlyCounts` 打开按半天，否则缺卡
 *   缺上班或下班任一端      → 半天
 * 迟到 / 早退只在「算一天」的结论上生效；半天优先，避免半勤被迟到覆盖。
 *
 * 工时口径（跟着打卡记录算，和状态判定相互独立）：
 *   上午段 = 上午上班打卡 → 上午下班打卡，下午段 = 下午上班打卡 → 下午下班打卡，
 *   每段**按标准时长封顶**。封顶是为了不让「早到半小时」把工时虚增成 8.5 小时 ——
 *   早到属于加班范畴，不该混进日常工时。午休天然被两段之间的间隔排除。
 *
 *   容错内的偏差同样不扣工时：迟到 3 分钟（允许迟到 20）从标准上班时间起算，
 *   早走 1 分钟（允许早退 10）按标准下班时间结算，这一段就是满额的标准时长。
 *   否则「容错」只挡住了迟到/早退的标记，工时却照样少一截，同一天两处口径打架；
 *   超出容错的部分才按实际打卡时间扣。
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
  /**
   * 加班晚走也算出勤：最后一次打卡比标准下班时间晚 `MIN_LATE_STAY_MINUTES` 以上时，
   * 即使中间卡缺一段（比如下午上班的卡打在傍晚、落到下班那一段）也按一天计。
   */
  lateStayCounts: boolean;
  /**
   * 离职人员扣除金额：给离职的人填一笔钱，按日工资折成工时从考勤里扣掉。
   *
   * 判定本身用不到它，但导出考勤表要按同一个开关决定「扣不扣」—— 页面没勾选时
   * 日历上不显示扣除，导出也不能偷偷扣，所以设置透传时得带上这一位。
   * 老版本前端不会传这个键，缺省按「不扣」处理，与页面默认值一致。
   */
  deductAmount?: boolean;
  /**
   * 按月单独设置的时间规则：`'2026-09'` → 4 条上下班时间。
   *
   * 工地上不同月份的作息会变（8 月 07:30 上班、9 月 07:00 上班），所以时间不能只有一套。
   * 没有写进这里的月份一律用上面的 `rules`。判定某个月时先用 `settingsForMonth`
   * 取当月那份，别直接拿 settings 去算 —— 那会用默认时间算错整月工时。
   */
  monthRules?: Record<string, readonly AttendanceTimeRule[]>;
}

/**
 * 换成「某个月」的视角：时间规则换成该月单独设置的那份（没有就沿用默认）。
 *
 * 其余开关（判定规则、扣除开关）不随月份变，原样带过去 —— 调用方拿到的仍然是一个
 * 可以直接喂给 `judgeAttendanceDay` 的完整设置。
 */
export function settingsForMonth<T extends AttendanceRuleSettings>(
  settings: T,
  month: string,
): AttendanceRuleSettings {
  const rules = settings.monthRules?.[month];
  // 不足 4 条视为脏数据：宁可退回默认，也不要拿半套规则算出一堆半天。
  return rules && rules.length === 4 ? { ...settings, rules } : settings;
}

/**
 * 「晚走」的认定门槛（分钟）。
 *
 * 取半小时是为了和加班记账的最小粒度对齐：不足半小时本就记不成加班，
 * 拿它当「明显还在岗」的证据就太弱了（18:05 打卡不该让缺卡的一天变成一整天）。
 */
export const MIN_LATE_STAY_MINUTES = 30;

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
 *
 * 每段的起止先过一遍容错：上班比标准时间晚、但没超过「允许迟到」的，按标准时间起算；
 * 下班比标准时间早、但没超过「允许早退」的，按标准时间结算。这样 07:03–11:29
 * （标准 07:00–11:30、迟到 20 / 早退 10）记的是满额 4.5 小时，而不是 4.4 小时。
 *
 * `fullDay` 打开时不分段，直接按「首末时长 − 午休」算整天：中间打卡缺一段却按一天计时，
 * 工时也得跟着按一天算，否则状态写着「一天」、时长只有半天。
 */
export function buildHalves(
  punches: readonly string[],
  settings: AttendanceRuleSettings,
  options: { fullDay?: boolean } = {},
): AttendanceHalfDay[] {
  const anchors = settings.rules.map((rule) => toMinutes(rule.time));
  const groups = new Map<number, string[]>();
  for (const time of [...punches].sort()) {
    const anchor = anchorIndexOf(toMinutes(time), anchors);
    const list = groups.get(anchor) ?? [];
    list.push(time);
    groups.set(anchor, list);
  }

  /** 上班：超出允许迟到才按实际时间算，容错内一律从标准时间起算（早到不改，反正会封顶）。 */
  const startMinutesOf = (time: string, anchor: number): number => {
    const actual = toMinutes(time);
    const rule = settings.rules[anchor];
    const tolerance = rule?.late ?? 0;
    return actual - anchors[anchor]! > tolerance ? actual : Math.min(actual, anchors[anchor]!);
  };

  /** 下班：超出允许早退才按实际时间算，容错内一律按标准时间结算。 */
  const endMinutesOf = (time: string, anchor: number): number => {
    const actual = toMinutes(time);
    const rule = settings.rules[anchor];
    const tolerance = rule?.early ?? 0;
    return anchors[anchor]! - actual > tolerance ? actual : Math.max(actual, anchors[anchor]!);
  };

  /** 整天：上午上班 → 下午下班，扣掉午休后按标准工时封顶。首末缺一端就算不出来。 */
  const fullHalf = (): AttendanceHalfDay | null => {
    const starts = groups.get(0);
    const ends = groups.get(3);
    if (!starts?.length || !ends?.length) return null;
    const start = starts[0]!;
    const end = ends[ends.length - 1]!;
    const lunch = Math.max(0, anchors[2]! - anchors[1]!);
    const standard = Math.max(0, anchors[3]! - anchors[0]! - lunch);
    const span = endMinutesOf(end, 3) - startMinutesOf(start, 0) - lunch;
    return { key: 'full', start, end, minutes: Math.min(Math.max(span, 0), standard) };
  };

  if (options.fullDay) {
    const full = fullHalf();
    if (full) return [full];
  }

  const halves: AttendanceHalfDay[] = [];

  const pair = (
    startAnchor: number,
    endAnchor: number,
    key: AttendanceHalfDay['key'],
  ): void => {
    const starts = groups.get(startAnchor);
    const ends = groups.get(endAnchor);
    if (!starts?.length || !ends?.length) return;
    // 上班取该段最早一次，下班取该段最晚一次：中间重复刷脸不影响边界。
    const start = starts[0]!;
    const end = ends[ends.length - 1]!;
    const standard = Math.max(0, anchors[endAnchor]! - anchors[startAnchor]!);
    const span = endMinutesOf(end, endAnchor) - startMinutesOf(start, startAnchor);
    halves.push({ key, start, end, minutes: Math.min(Math.max(span, 0), standard) });
  };

  pair(0, 1, 'morning');
  pair(2, 3, 'afternoon');

  // 只有上班和下班两次打卡：按「首末时长 − 午休」补算一整天，
  // 否则勾选了「缺中间打卡也算一天」时会出现状态正常但工时 0 的矛盾。
  if (halves.length === 0) {
    const full = fullHalf();
    if (full) halves.push(full);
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
  const rules = settings.rules;
  const anchors = rules.map((rule) => toMinutes(rule.time));

  const hits = new Set(sorted.map((punch) => anchorIndexOf(toMinutes(punch), anchors)));
  const hasStart = hits.has(0);
  const hasMorningEnd = hits.has(1);
  const hasAfternoonStart = hits.has(2);
  const hasEnd = hits.has(3);

  // 加班晚走：最后一次打卡比标准下班时间晚半小时以上，人显然还在岗。
  // 这种天的「缺中间卡」多半是打卡时刻落到了相邻时段（下午上班打在傍晚会被归到下班段），
  // 不该因此只算半天 —— 晚走的时长另算加班，出勤本身仍是一整天。
  const stayedLate =
    settings.lateStayCounts && toMinutes(checkOut) - anchors[3]! >= MIN_LATE_STAY_MINUTES;

  // 中间打卡缺一段（缺上午下班或下午上班）时，勾了「缺中间打卡也算一天」才是一整天；
  // 两端齐全、中间也齐全就是正常一天。加班晚走的天同理按一天计。
  const middleIncomplete = !hasMorningEnd || !hasAfternoonStart;
  const countsFullDay =
    hasStart && hasEnd && (!middleIncomplete || settings.missingMiddleCounts || stayedLate);
  // 缺一段却按一天计：工时也按整天补足，不让「一天」只剩半天时长。
  const halves = buildHalves(sorted, settings, {
    fullDay: countsFullDay && middleIncomplete,
  });
  const hours = toHours(halves.reduce((sum, half) => sum + half.minutes, 0));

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

  // 加班与状态无关：下班时间之后还在岗的时长，按半小时记账（两个容错决定零头抹/补）。
  const overtime = buildOvertime(checkOut, anchors[3]!, rules[3]!.late, rules[3]!.early);

  const late = toMinutes(checkIn) > anchors[0]! + rules[0]!.late;
  const early = toMinutes(checkOut) < anchors[3]! - rules[3]!.early;
  const fullDayStatus = (): AttendanceDayStatus => (late ? 'late' : early ? 'early' : 'normal');

  // 上班、下班两端都有：中间两段决定是不是一整天。
  if (hasStart && hasEnd) {
    return verdict(countsFullDay ? fullDayStatus() : 'half', overtime);
  }
  // 只有「上午下班 + 下午上班」：没有任何一端，勾选也只算半天。
  if (hasMorningEnd && hasAfternoonStart) {
    return verdict(settings.middleOnlyCounts ? 'half' : 'missing', overtime);
  }
  return verdict('half', overtime);
}
