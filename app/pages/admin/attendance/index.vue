<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useStorage } from '@vueuse/core';
import {
  ElButton,
  ElButtonGroup,
  ElCheckbox,
  ElDatePicker,
  ElDialog,
  ElDrawer,
  ElInputNumber,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElSelect,
  ElTimeSelect,
  ElUpload,
  type UploadFile,
} from 'element-plus';
import NomiIcon from '../../../components/layout/NomiIcon.vue';
import NomiFieldTip from '../../../components/layout/NomiFieldTip.vue';
import { useMobileLayout } from '../../../composables/useMobileLayout';
import {
  deleteAttendanceTemplate,
  exportAttendance,
  fetchAttendanceDeduction,
  fetchAttendanceExportPeople,
  fetchAttendanceMembers,
  fetchAttendanceMonth,
  fetchAttendanceProjects,
  fetchAttendanceTemplates,
  importDingTalkAttendance,
  saveAttendanceDeduction,
  saveAttendanceManual,
  saveAttendanceManualBatch,
  uploadAttendanceTemplate,
  type AttendanceDeductionSource,
  type AttendanceExportPersonOption,
  type AttendanceImportResult,
  type AttendanceTemplateItem,
} from '../../../services/attendance';
import { saveBase64File } from '../../../utils/download';
import type { DepartmentItem } from '../../../types/permission';
import {
  deductionHoursOf,
  differenceAmountOf,
  differenceHoursOf,
  planAttendanceDeduction,
  standardWorkMinutes,
  type AttendanceDeductionKind,
  type AttendanceDeductionPlan,
  type AttendanceDeductionRequest,
} from '../../../utils/attendance-deduction';
import {
  buildAttendanceBatchItems,
  judgeAttendanceDay,
  resolveDayHours,
  type AttendanceBatchCandidate,
  type AttendanceDayStatus,
  type AttendanceDayVerdict,
  type AttendanceManualOverride,
  type AttendancePunchNote,
} from '../../../utils/attendance';

definePageMeta({ layout: 'admin', keepalive: true });
defineOptions({ name: 'NomiAdminAttendance' });

const { t, locale } = useI18n();
useHead({ title: computed(() => t('layout.menu.attendance')) });
const { isMobile } = useMobileLayout();

type TimeRuleKey = 'morningStart' | 'morningEnd' | 'afternoonStart' | 'afternoonEnd';

interface TimeRule {
  key: TimeRuleKey;
  time: string;
  /** 允许迟到分钟数：晚于该时间多久才算异常。 */
  late: number;
  /** 允许早退分钟数：早于该时间多久才算异常。 */
  early: number;
}

interface AttendanceSettings {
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
  /** 离职人员扣除差价：(考勤工资 − 实际工资) × 考勤天数 折成工时扣掉 */
  deductDifference: boolean;
}

function createDefaultSettings(): AttendanceSettings {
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
    deductDifference: false,
  };
}

function cloneSettings(source: AttendanceSettings): AttendanceSettings {
  return { ...source, rules: source.rules.map((rule) => ({ ...rule })) };
}

/** 老版本本地偏好里没有新勾选项，读出来时用默认值补齐。 */
function normalizeSettings(source: Partial<AttendanceSettings> | null | undefined): AttendanceSettings {
  const defaults = createDefaultSettings();
  return {
    rules: source?.rules?.length ? source.rules.map((rule) => ({ ...rule })) : defaults.rules,
    singlePunchCounts: source?.singlePunchCounts ?? defaults.singlePunchCounts,
    missingMiddleCounts: source?.missingMiddleCounts ?? defaults.missingMiddleCounts,
    middleOnlyCounts: source?.middleOnlyCounts ?? defaults.middleOnlyCounts,
    lateStayCounts: source?.lateStayCounts ?? defaults.lateStayCounts,
    deductAmount: source?.deductAmount ?? defaults.deductAmount,
    deductDifference: source?.deductDifference ?? defaults.deductDifference,
  };
}

// 设置是页面级偏好，刷新后仍保留；判定规则跟着设置走，改了立刻重算日历。
const storedSettings = useStorage<AttendanceSettings>(
  'nomi-attendance-settings',
  createDefaultSettings(),
);
const activeSettings = computed(() => normalizeSettings(storedSettings.value));
const settingsVisible = ref(false);
const draftSettings = ref<AttendanceSettings>(normalizeSettings(storedSettings.value));

function openSettings(): void {
  draftSettings.value = normalizeSettings(storedSettings.value);
  settingsVisible.value = true;
}

function saveSettings(): void {
  storedSettings.value = cloneSettings(draftSettings.value);
  settingsVisible.value = false;
  ElMessage.success(t('layout.attendance.settings.saved'));
}

function resetSettings(): void {
  draftSettings.value = createDefaultSettings();
}

// --- 项目 / 人员 -------------------------------------------------------------

interface PersonOption {
  id: number;
  nickname: string;
  departmentIds: number[];
}

const departments = ref<DepartmentItem[]>([]);
const members = ref<PersonOption[]>([]);
const projectLoading = ref(false);

const departmentMap = computed(() => new Map(departments.value.map((item) => [item.id, item])));

/**
 * 顶级项目：pid=0 的根节点；非超管只拿到「本部门 + 子部门」，
 * 父级不在结果里的节点也是可见范围内的顶级项目。
 */
const topProjects = computed<DepartmentItem[]>(() => {
  const ids = new Set(departments.value.map((item) => item.id));
  return departments.value
    .filter((item) => item.status === 1 && (item.pid === 0 || !ids.has(item.pid)))
    .sort((a, b) => b.weigh - a.weigh);
});

/** 沿 pid 往上走到根，得到某个项目所属的顶级项目。 */
function rootProjectOf(id: number): DepartmentItem | undefined {
  let current = departmentMap.value.get(id);
  let guard = 0;
  while (current && current.pid !== 0 && guard < 20) {
    const parent = departmentMap.value.get(current.pid);
    if (!parent) break;
    current = parent;
    guard += 1;
  }
  return current;
}

const selectedProject = ref<number | null>(null);
const selectedPerson = ref<number | null>(null);

watch(
  topProjects,
  (list) => {
    if (!list.some((item) => item.id === selectedProject.value)) {
      selectedProject.value = list[0]?.id ?? null;
    }
  },
  { immediate: true },
);

/** 当前项目下的账号：账号任一项目归属上溯到根等于当前顶级项目。 */
const projectMembers = computed<readonly PersonOption[]>(() => {
  const projectId = selectedProject.value;
  if (!projectId) return [];
  return members.value.filter((member) =>
    member.departmentIds.some((id) => rootProjectOf(id)?.id === projectId),
  );
});

watch(
  projectMembers,
  (list) => {
    if (!list.some((member) => member.id === selectedPerson.value)) {
      selectedPerson.value = list[0]?.id ?? null;
    }
  },
  { immediate: true },
);

/**
 * 项目与人员下拉。
 *
 * 走考勤自己的接口（`business/attendance/index`），不走部门/账号管理那两个：
 * 项目管理员只有业务节点，问 `system/department/index` 会 401，
 * 结果就是项目下拉和人员列表一起空着，页面看着像没数据。
 * 可见范围仍是服务端按「本部门 + 子部门」推导，前端不做二次裁剪。
 */
async function loadOptions(): Promise<void> {
  projectLoading.value = true;
  try {
    const [projectResult, memberResult] = await Promise.allSettled([
      fetchAttendanceProjects(),
      fetchAttendanceMembers(),
    ]);
    if (projectResult.status === 'fulfilled') {
      departments.value = projectResult.value.list;
    }
    if (memberResult.status === 'fulfilled') {
      members.value = memberResult.value.list;
    }
  } finally {
    projectLoading.value = false;
  }
}

onMounted(loadOptions);

// --- 打卡数据 ---------------------------------------------------------------

const today = new Date();
const year = ref(today.getFullYear());
const month = ref(today.getMonth());

/** date（YYYY-MM-DD） → 当天打卡时刻 */
const monthDays = ref<Map<string, string[]>>(new Map());
/** date（YYYY-MM-DD） → 人工填的时长；没有条目就是全自动 */
const monthOverrides = ref<Map<string, AttendanceManualOverride>>(new Map());
const monthLoading = ref(false);

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function currentMonthKey(): string {
  return `${year.value}-${pad(month.value + 1)}`;
}

async function loadMonth(): Promise<void> {
  const userId = selectedPerson.value;
  if (!userId) {
    monthDays.value = new Map();
    monthOverrides.value = new Map();
    return;
  }
  monthLoading.value = true;
  try {
    const result = await fetchAttendanceMonth(userId, currentMonthKey());
    monthDays.value = new Map(result.days.map((day) => [day.workDate, day.punches]));
    monthOverrides.value = new Map(
      result.days
        .filter((day) => day.manualHours !== null || day.manualOvertime !== null)
        .map((day) => [day.workDate, { hours: day.manualHours, overtime: day.manualOvertime }]),
    );
  } catch (error) {
    monthDays.value = new Map();
    monthOverrides.value = new Map();
    ElMessage.error((error as Error).message);
  } finally {
    monthLoading.value = false;
  }
}

watch([selectedPerson, year, month], () => {
  void loadMonth();
});

// --- 判定规则 ---------------------------------------------------------------

type DayStatus = AttendanceDayStatus;
type DayRecord = AttendanceDayVerdict;

const statuses: readonly DayStatus[] = ['normal', 'late', 'early', 'half', 'missing'];
const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

interface CalendarDay {
  date: number;
  inMonth: boolean;
  isToday: boolean;
  record: DayRecord | null;
  /** 最终展示的工时 / 加班（人工值优先，见 resolveDayHours） */
  hours: number;
  overtime: number;
  hoursManual: boolean;
  overtimeManual: boolean;
  /** 当天被离职扣除的工时（同一天可能既有扣金额又有扣差价） */
  deductions: Array<{ kind: AttendanceDeductionKind; hours: number }>;
}

/** 判定一天的规则写在 utils/attendance.ts 里，页面只负责把设置传进去。 */
function evaluateDay(punches: readonly string[]): DayRecord {
  return judgeAttendanceDay(punches, activeSettings.value);
}

const hasMonthData = computed(() => monthDays.value.size > 0);

/** 固定 6 行 × 7 列，避免切换月份时日历高度跳动。 */
const calendarDays = computed<CalendarDay[]>(() => {
  const firstWeekday = (new Date(year.value, month.value, 1).getDay() + 6) % 7; // 周一开头
  const daysInMonth = new Date(year.value, month.value + 1, 0).getDate();
  const daysInPrevMonth = new Date(year.value, month.value, 0).getDate();
  const monthKey = currentMonthKey();
  const hasData = hasMonthData.value;
  const cells: CalendarDay[] = [];
  const blank = (date: number): CalendarDay => ({
    date,
    inMonth: false,
    isToday: false,
    record: null,
    hours: 0,
    overtime: 0,
    hoursManual: false,
    overtimeManual: false,
    deductions: [],
  });

  for (let index = 0; index < 42; index += 1) {
    const offset = index - firstWeekday;
    if (offset < 0) {
      cells.push(blank(daysInPrevMonth + offset + 1));
      continue;
    }
    if (offset >= daysInMonth) {
      cells.push(blank(offset - daysInMonth + 1));
      continue;
    }

    const day = offset + 1;
    const dateKey = `${monthKey}-${pad(day)}`;
    const punches = monthDays.value.get(dateKey) ?? [];
    const weekday = new Date(year.value, month.value, day).getDay();
    const isWeekend = weekday === 0 || weekday === 6;

    let record: DayRecord | null = null;
    if (punches.length > 0) record = evaluateDay(punches);
    // 有本月数据时，工作日没有打卡记录就是缺卡；没数据时整月留白，不误报缺卡。
    else if (hasData && !isWeekend) record = evaluateDay([]);

    // 人工值只覆盖「最终记多少小时」，状态与打卡明细仍是按打卡算出来的。
    const resolved = record ? resolveDayHours(record, monthOverrides.value.get(dateKey)) : null;

    cells.push({
      date: day,
      inMonth: true,
      isToday:
        day === today.getDate() &&
        month.value === today.getMonth() &&
        year.value === today.getFullYear(),
      record,
      hours: resolved?.hours ?? 0,
      overtime: resolved?.overtime ?? 0,
      hoursManual: resolved?.hoursManual ?? false,
      overtimeManual: resolved?.overtimeManual ?? false,
      deductions: deductionByDate.value.get(dateKey) ?? [],
    });
  }
  return cells;
});

const dateLocale = computed(() => (String(locale.value).startsWith('zh') ? 'zh-CN' : 'en-US'));

const monthLabel = computed(() =>
  new Intl.DateTimeFormat(dateLocale.value, { year: 'numeric', month: 'long' }).format(
    new Date(year.value, month.value, 1),
  ),
);

/** 本月工时合计 / 日均 / 加班：缺卡那天工时是 0，不计入日均分母。 */
const monthHours = computed(() => {
  const days = calendarDays.value.filter((day) => day.inMonth && day.record);
  const round = (value: number): number => Math.round(value * 10) / 10;
  const total = round(days.reduce((sum, day) => sum + day.hours, 0));
  const overtime = round(days.reduce((sum, day) => sum + day.overtime, 0));
  const workedDays = days.filter((day) => day.hours > 0).length;
  return {
    total,
    overtime,
    average: workedDays ? round(total / workedDays) : 0,
  };
});

const stats = computed(() => {
  const records = calendarDays.value
    .filter((day) => day.inMonth && day.record)
    .map((day) => day.record!);
  const count = (status: DayStatus): number =>
    records.filter((record) => record.status === status).length;
  // 出勤天数不含缺卡：缺卡是「该来没来」，不能算进已出勤。
  const attendedDays = records.filter((record) => record.status !== 'missing').length;

  return [
    { key: 'totalDays', value: String(attendedDays), icon: 'users' },
    { key: 'normal', value: String(count('normal')), icon: 'check' },
    {
      key: 'exception',
      value: String(count('late') + count('early') + count('half')),
      icon: 'clock',
    },
    { key: 'missing', value: String(count('missing')), icon: 'file' },
  ];
});

function shiftMonth(delta: number): void {
  const next = new Date(year.value, month.value + delta, 1);
  year.value = next.getFullYear();
  month.value = next.getMonth();
}

function goToday(): void {
  year.value = today.getFullYear();
  month.value = today.getMonth();
}

function statusTag(status: DayStatus): string {
  if (status === 'normal') return 'nomi-tag--success';
  if (status === 'half') return 'nomi-tag--primary';
  if (status === 'missing') return 'nomi-tag--missing';
  return 'nomi-tag--warn';
}

// --- 单日打卡详情 -----------------------------------------------------------

const detailVisible = ref(false);
const activeDetail = ref<{
  label: string;
  /** YYYY-MM-DD：保存手动时长时用它定位到「哪一天」 */
  dateKey: string;
  record: DayRecord | null;
} | null>(null);

/** 详情里正在编辑的两个数字；null = 留空（回到自动计算）。 */
const detailHoursInput = ref<number | null>(null);
const detailOvertimeInput = ref<number | null>(null);
const savingHours = ref(false);
const restoringHours = ref(false);

const anchorKeys = ['morningStart', 'morningEnd', 'afternoonStart', 'afternoonEnd'] as const;

function anchorLabel(index: number): string {
  return t(`layout.attendance.settings.${anchorKeys[index] ?? 'morningStart'}`);
}

function noteText(note: AttendancePunchNote): string {
  if (note.state === 'late') return t('layout.attendance.detail.late', { count: note.offset });
  if (note.state === 'early') return t('layout.attendance.detail.early', { count: note.offset });
  return t('layout.attendance.detail.onTime');
}

function noteTag(state: AttendancePunchNote['state']): string {
  return state === 'ok' ? 'nomi-tag--success' : 'nomi-tag--warn';
}

/** 半段名称：上午段 / 下午段 / 整天（缺中间两段时按整天兜底算的情况）。 */
const halfKeys = { morning: 'morning', afternoon: 'afternoon', full: 'fullDay' } as const;

function openDayDetail(day: CalendarDay): void {
  if (!day.inMonth) return;
  const dateKey = `${currentMonthKey()}-${pad(day.date)}`;
  activeDetail.value = {
    label: new Intl.DateTimeFormat(dateLocale.value, {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'long',
    }).format(new Date(year.value, month.value, day.date)),
    dateKey,
    record: day.record,
  };
  // 输入框回填「当前生效值」：有人工值用人工值，否则用算出来的值。
  detailHoursInput.value = day.record ? day.hours : null;
  detailOvertimeInput.value = day.record ? day.overtime : null;
  detailVisible.value = true;
}

const detailPunches = computed(() => activeDetail.value?.record?.notes ?? []);

/** 当天被离职扣除的工时（详情里也标出来，和日历一致）。 */
const activeDeductions = computed(() => {
  const key = activeDetail.value?.dateKey;
  return key ? (deductionByDate.value.get(key) ?? []) : [];
});
const detailHalves = computed(() => activeDetail.value?.record?.halves ?? []);
/** 只有拿到当天记录才允许改；整月没数据 / 周末空白的格子不进这里。 */
const detailEditable = computed(() => Boolean(activeDetail.value?.record));

const activeOverride = computed<AttendanceManualOverride | null>(() => {
  const key = activeDetail.value?.dateKey;
  return key ? (monthOverrides.value.get(key) ?? null) : null;
});

/** 工时构成里的加班行按「最终值」展示，手动改过才是那个人工数字。 */
const detailOvertimeHours = computed(() => {
  const override = activeOverride.value?.overtime;
  if (override !== null && override !== undefined) return override;
  return activeDetail.value?.record?.overtime?.hours ?? 0;
});

/** 保存结果写回本地覆盖表：两项都空说明这天回到自动计算，那条记录直接删掉。 */
function applyManualOverride(
  dateKey: string,
  saved: { manualHours: number | null; manualOvertime: number | null },
): void {
  const next = new Map(monthOverrides.value);
  if (saved.manualHours === null && saved.manualOvertime === null) next.delete(dateKey);
  else next.set(dateKey, { hours: saved.manualHours, overtime: saved.manualOvertime });
  monthOverrides.value = next;
}

/**
 * 保存手动时长。
 *
 * 和自动算出来的一样时不写库（存 null）：否则「手动」标记会一直挂在明细上，
 * 让人以为有人动过。两项都空就相当于恢复自动计算。
 */
async function saveDetailHours(): Promise<void> {
  const detail = activeDetail.value;
  const record = detail?.record;
  const userId = selectedPerson.value;
  if (!detail || !record || !userId) return;

  const round = (value: number): number => Math.round(value * 10) / 10;
  const hoursInput = detailHoursInput.value === null ? null : round(detailHoursInput.value);
  const overtimeInput =
    detailOvertimeInput.value === null ? null : round(detailOvertimeInput.value);
  const autoHours = round(record.hours);
  const autoOvertime = round(record.overtime?.hours ?? 0);
  const hours = hoursInput !== null && Math.abs(hoursInput - autoHours) < 0.05 ? null : hoursInput;
  const overtime =
    overtimeInput !== null && Math.abs(overtimeInput - autoOvertime) < 0.05 ? null : overtimeInput;

  savingHours.value = true;
  try {
    const saved = await saveAttendanceManual({
      userId,
      workDate: detail.dateKey,
      hours,
      overtime,
    });
    applyManualOverride(detail.dateKey, saved);
    // 扣除额度是按「当天工时 + 加班」算的，人工值一改就要重算，否则会按旧工时扣。
    void loadDeduction();
    detailHoursInput.value = saved.manualHours ?? autoHours;
    detailOvertimeInput.value = saved.manualOvertime ?? autoOvertime;
    ElMessage.success(t('layout.attendance.detail.saved'));
    // 保存即完成一次编辑：关掉详情，日历上立刻能看到改后的时长。
    detailVisible.value = false;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    savingHours.value = false;
  }
}

/** 这一天有没有人工填过时长：没有就没什么可恢复的，按钮置灰。 */
const hasManualOverride = computed(() => {
  const override = activeOverride.value;
  return Boolean(override && (override.hours !== null || override.overtime !== null));
});

/**
 * 恢复考勤：把这一天人工填的工时与加班一并清掉，回到按打卡记录自动计算。
 *
 * 走的是同一个保存接口（两项都传 null），不额外加「删除」接口 —— 服务端的
 * 「清空人工值」本来就是这么表达的，多一个入口只会让两边的口径分叉。
 */
async function restoreDetailHours(): Promise<void> {
  const detail = activeDetail.value;
  const record = detail?.record;
  const userId = selectedPerson.value;
  if (!detail || !record || !userId) return;

  restoringHours.value = true;
  try {
    const saved = await saveAttendanceManual({
      userId,
      workDate: detail.dateKey,
      hours: null,
      overtime: null,
    });
    applyManualOverride(detail.dateKey, saved);
    void loadDeduction();
    ElMessage.success(t('layout.attendance.detail.restored'));
    // 和保存一样关掉详情：日历上那天的时长会立刻变回按打卡算的结果。
    detailVisible.value = false;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    restoringHours.value = false;
  }
}

/** 标准时间两行：上午用规则 0/1，下午用规则 2/3。 */
const standardLines = computed(() =>
  [0, 1].map((half) => {
    const start = activeSettings.value.rules[half * 2]!;
    const end = activeSettings.value.rules[half * 2 + 1]!;
    return {
      key: half === 0 ? 'morning' : 'afternoon',
      range: `${start.time} - ${end.time}`,
      tolerance: t('layout.attendance.detail.tolerance', { late: start.late, early: end.early }),
    };
  }),
);

// --- 批量修改考勤 -----------------------------------------------------------

/**
 * 批量弹窗只改「当前人员 × 当前月份」，人换了、月份翻了要重新开一次 ——
 * 本月三十来行的草稿与日历共用同一份数据，跨月跨人拼在一起会让改动落到别人头上。
 *
 * 草稿存 date（YYYY-MM-DD）→ 用户填的两个数字；null 表示留空（回到自动计算）。
 * 真正提交哪些天由 buildAttendanceBatchItems 决定，口径见 utils/attendance.ts。
 */
const batchVisible = ref(false);
const batchSaving = ref(false);
const batchDraft = ref<Map<string, AttendanceManualOverride>>(new Map());
/** 批量填入的日期区间（只能选本月） */
const batchRange = ref<[Date, Date] | null>(null);
const batchFillHours = ref<number | null>(null);
const batchFillOvertime = ref<number | null>(null);

const round1 = (value: number): number => Math.round(value * 10) / 10;

function dayKeyOf(value: Date): string {
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/** 日期区间只能选本月：草稿是按当前月份建的，跨月的日期没有对应的行。 */
function isOutsideMonth(value: Date): boolean {
  return value.getFullYear() !== year.value || value.getMonth() !== month.value;
}

const batchPersonName = computed(
  () => projectMembers.value.find((person) => person.id === selectedPerson.value)?.nickname ?? '',
);

/** 有考勤记录的天才允许改：空白格子（周末 / 没数据）没有自动值可比，改了也说不清算不算出勤。 */
const batchCandidates = computed<AttendanceBatchCandidate[]>(() =>
  calendarDays.value
    .filter((day) => day.inMonth && day.record)
    .map((day) => ({
      workDate: `${currentMonthKey()}-${pad(day.date)}`,
      autoHours: round1(day.record!.hours),
      autoOvertime: round1(day.record!.overtime?.hours ?? 0),
      hours: round1(day.hours),
      overtime: round1(day.overtime),
    })),
);

const batchChanges = computed(() =>
  buildAttendanceBatchItems(batchCandidates.value, batchDraft.value),
);

/** 改过的天数（日期集合）：列表里给这几行描边，一眼看出改了哪些。 */
const batchChangedKeys = computed(
  () => new Set(batchChanges.value.map((item) => item.workDate)),
);

interface BatchRow {
  dateKey: string;
  dayNumber: number;
  weekdayKey: (typeof weekdays)[number];
  weekend: boolean;
  status: DayStatus | null;
  hasRecord: boolean;
  /** 草稿值；null = 留空（按打卡自动计算） */
  hours: number | null;
  overtime: number | null;
  changed: boolean;
}

const batchRows = computed<BatchRow[]>(() => {
  const monthKey = currentMonthKey();
  return calendarDays.value
    .filter((day) => day.inMonth)
    .map((day) => {
      const dateKey = `${monthKey}-${pad(day.date)}`;
      const weekday = new Date(year.value, month.value, day.date).getDay();
      const draft = batchDraft.value.get(dateKey);
      return {
        dateKey,
        dayNumber: day.date,
        weekdayKey: weekdays[(weekday + 6) % 7]!,
        weekend: weekday === 0 || weekday === 6,
        status: day.record?.status ?? null,
        hasRecord: Boolean(day.record),
        hours: draft ? draft.hours : null,
        overtime: draft ? draft.overtime : null,
        changed: batchChangedKeys.value.has(dateKey),
      };
    });
});

/** 打开时把「当前生效值」灌进草稿：用户看到的就是日历上的数字，改起来只是微调。 */
function initBatchDraft(): void {
  const monthKey = currentMonthKey();
  const next = new Map<string, AttendanceManualOverride>();
  for (const day of calendarDays.value) {
    if (!day.inMonth || !day.record) continue;
    next.set(`${monthKey}-${pad(day.date)}`, {
      hours: round1(day.hours),
      overtime: round1(day.overtime),
    });
  }
  batchDraft.value = next;
}

function openBatch(): void {
  if (!selectedPerson.value) {
    ElMessage.warning(t('layout.attendance.personEmpty'));
    return;
  }
  initBatchDraft();
  // 默认整月：最常见的用法是「这个月都按同一个数改」。
  batchRange.value = [new Date(year.value, month.value, 1), new Date(year.value, month.value + 1, 0)];
  batchFillHours.value = null;
  batchFillOvertime.value = null;
  batchVisible.value = true;
}

function setBatchValue(
  dateKey: string,
  field: 'hours' | 'overtime',
  value: number | null | undefined,
): void {
  const current = batchDraft.value.get(dateKey) ?? { hours: null, overtime: null };
  const next = new Map(batchDraft.value);
  next.set(dateKey, { ...current, [field]: value ?? null });
  batchDraft.value = next;
}

/** 单行恢复自动：两个数字都留空，相当于「这天按打卡算」。 */
function resetBatchRow(dateKey: string): void {
  const next = new Map(batchDraft.value);
  next.set(dateKey, { hours: null, overtime: null });
  batchDraft.value = next;
}

/** 区间内的日期（含两端）；两端顺序颠倒了也能用。 */
function batchRangeKeys(): { start: string; end: string } | null {
  const [from, to] = batchRange.value ?? [];
  if (!from || !to) return null;
  const start = dayKeyOf(from);
  const end = dayKeyOf(to);
  return start <= end ? { start, end } : { start: end, end: start };
}

/**
 * 批量填入：把区间内每天改成同一个值。
 * mode='fill' 只替换填了数的那一项（另一项保持原样）；mode='auto' 把两项都清空。
 */
function applyBatchFill(mode: 'fill' | 'auto'): void {
  const range = batchRangeKeys();
  if (!range) {
    ElMessage.warning(t('layout.attendance.batch.rangeRequired'));
    return;
  }
  if (mode === 'fill' && batchFillHours.value === null && batchFillOvertime.value === null) {
    ElMessage.warning(t('layout.attendance.batch.valueRequired'));
    return;
  }

  const next = new Map(batchDraft.value);
  let count = 0;
  for (const row of batchRows.value) {
    if (!row.hasRecord || row.dateKey < range.start || row.dateKey > range.end) continue;
    const current = next.get(row.dateKey) ?? { hours: null, overtime: null };
    next.set(
      row.dateKey,
      mode === 'auto'
        ? { hours: null, overtime: null }
        : {
            hours: batchFillHours.value === null ? current.hours : round1(batchFillHours.value),
            overtime:
              batchFillOvertime.value === null ? current.overtime : round1(batchFillOvertime.value),
          },
    );
    count += 1;
  }
  batchDraft.value = next;

  if (count === 0) ElMessage.warning(t('layout.attendance.batch.rangeEmpty'));
  else if (mode === 'auto') ElMessage.success(t('layout.attendance.batch.autoApplied', { count }));
  else ElMessage.success(t('layout.attendance.batch.filled', { count }));
}

async function submitBatch(): Promise<void> {
  const userId = selectedPerson.value;
  const items = batchChanges.value;
  if (!userId) {
    ElMessage.warning(t('layout.attendance.personEmpty'));
    return;
  }
  if (items.length === 0) {
    ElMessage.warning(t('layout.attendance.batch.nothing'));
    return;
  }

  batchSaving.value = true;
  try {
    const result = await saveAttendanceManualBatch({ userId, items });
    // 只合并本次写到的天：批量弹窗期间别的地方没改，整份覆盖也可以，但不清空更稳。
    const next = new Map(monthOverrides.value);
    for (const saved of result.saved) {
      if (saved.manualHours === null && saved.manualOvertime === null) next.delete(saved.workDate);
      else next.set(saved.workDate, { hours: saved.manualHours, overtime: saved.manualOvertime });
    }
    monthOverrides.value = next;
    void loadDeduction();
    batchVisible.value = false;
    ElMessage.success(t('layout.attendance.batch.saved', { count: result.count }));
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    batchSaving.value = false;
  }
}

// --- 离职扣除 ---------------------------------------------------------------

/**
 * 离职扣除：把「一笔钱」折成「几个工时」，从最后一次考勤往前扣。
 *
 * 数据分两处：离职日期 / 金额 / 日工资 / 全部打卡记录从服务端取（这些是事实），
 * 折算与分摊在本地做 —— 它依赖设置里的标准日工时，设置一改日历就该立刻跟着变，
 * 不该再跑一趟接口把一份算好的结果读回来。
 */
const deductionInfo = ref<AttendanceDeductionSource | null>(null);
const deductionLoading = ref(false);
const deductionVisible = ref(false);
const deductionSaving = ref(false);
/** 弹窗里的草稿：离职日期 + 金额，保存前只影响预览 */
const deductionForm = ref<{ resignDate: string; amount: number | null }>({
  resignDate: '',
  amount: null,
});

async function loadDeduction(): Promise<void> {
  const userId = selectedPerson.value;
  if (!userId) {
    deductionInfo.value = null;
    return;
  }
  deductionLoading.value = true;
  try {
    const info = await fetchAttendanceDeduction(userId);
    // 请求回来时可能已经换了人：别把上一个人的工资和打卡扣到当前人头上。
    if (selectedPerson.value !== userId) return;
    deductionInfo.value = info;
  } catch (error) {
    deductionInfo.value = null;
    ElMessage.error((error as Error).message);
  } finally {
    deductionLoading.value = false;
  }
}

watch(selectedPerson, () => void loadDeduction(), { immediate: true });

/** 标准日工时（分钟）：设置里的上午段 + 下午段，金额就是按它折工时的。 */
const standardMinutes = computed(() => standardWorkMinutes(activeSettings.value));

/**
 * 某人的每天可扣工时：正班 + 加班。
 *
 * 用的是「最终展示值」（人工改过的优先），否则日历上写着 4.0 小时、扣的时候却按
 * 打卡算出的 3.5 小时扣，两处对不上。
 */
function deductionDaysOf(
  info: AttendanceDeductionSource,
): Array<{ workDate: string; hours: number }> {
  return info.days.map((day) => {
    const verdict = judgeAttendanceDay(day.punches, activeSettings.value);
    const resolved = resolveDayHours(verdict, {
      hours: day.manualHours,
      overtime: day.manualOvertime,
    });
    return { workDate: day.workDate, hours: resolved.hours + resolved.overtime };
  });
}

/** 当前人员每天的可扣工时（正班 + 加班），分摊和差价共用一份。 */
const deductionDays = computed(() =>
  deductionInfo.value ? deductionDaysOf(deductionInfo.value) : [],
);

/** 考勤工时合计（小时）：差价按「日差价 × 考勤天数」算，天数是它除标准日工时得来的。 */
const deductionAttendanceHours = computed(() =>
  round1(deductionDays.value.reduce((sum, day) => sum + day.hours, 0)),
);

/** 考勤天数（天）：用于把日差价累成总金额，也让弹窗能说清「按几天算的」。 */
const deductionAttendanceDays = computed(() => {
  const standardHours = standardMinutes.value / 60;
  return standardHours > 0 ? round1(deductionAttendanceHours.value / standardHours) : 0;
});

/**
 * 当前设置 + 金额对应的扣除请求。
 *
 * 没离职日期就不扣（那还是在职的人）；两条都没勾、或日工资没填，也扣不出东西来。
 * 金额为 0 时 `deductionHoursOf` 返回 0，直接跳过，不会凭空多扣半点。
 */
function deductionRequestsOf(
  info: AttendanceDeductionSource,
  amount: number | null,
): AttendanceDeductionRequest[] {
  const requests: AttendanceDeductionRequest[] = [];
  if (!info.resignDate) return requests;
  const minutes = standardMinutes.value;
  if (activeSettings.value.deductAmount) {
    const hours = deductionHoursOf(amount, info.dailyWage, minutes);
    if (hours > 0) requests.push({ kind: 'amount', hours });
  }
  if (activeSettings.value.deductDifference) {
    const hours = differenceHoursOf(
      info.dailyWage,
      info.actualWage,
      deductionAttendanceHours.value,
      minutes,
    );
    if (hours > 0) requests.push({ kind: 'difference', hours });
  }
  return requests;
}

/** 已保存的扣除：日历上的色块和本月合计都用它。 */
const deductionPlan = computed<AttendanceDeductionPlan | null>(() => {
  const info = deductionInfo.value;
  if (!info) return null;
  const requests = deductionRequestsOf(info, info.amount);
  if (requests.length === 0) return null;
  return planAttendanceDeduction(requests, deductionDays.value);
});

/** 弹窗预览：跟着输入框里的金额走，还没保存就能看到会扣到哪几天。 */
const deductionPreview = computed<AttendanceDeductionPlan | null>(() => {
  const info = deductionInfo.value;
  if (!info) return null;
  const requests = deductionRequestsOf(info, deductionForm.value.amount);
  if (requests.length === 0) return null;
  return planAttendanceDeduction(requests, deductionDays.value);
});

/** 日期 → 当天被扣的明细（同一天可能既有扣金额又有扣差价）。 */
const deductionByDate = computed(() => {
  const map = new Map<string, Array<{ kind: AttendanceDeductionKind; hours: number }>>();
  for (const entry of deductionPlan.value?.entries ?? []) {
    const list = map.get(entry.workDate) ?? [];
    list.push({ kind: entry.kind, hours: entry.hours });
    map.set(entry.workDate, list);
  }
  return map;
});

/** 本月合计里的扣除（只统计当前显示月份，跨月扣的部分各自算各自的月）。 */
const deductionTotals = computed(() => {
  const plan = deductionPlan.value;
  if (!plan) return { amount: 0, difference: 0, total: 0 };
  const monthKey = currentMonthKey();
  let amount = 0;
  let difference = 0;
  for (const entry of plan.entries) {
    if (!entry.workDate.startsWith(monthKey)) continue;
    if (entry.kind === 'amount') amount += entry.hours;
    else difference += entry.hours;
  }
  return { amount: round1(amount), difference: round1(difference), total: round1(amount + difference) };
});

const deductionPersonName = computed(
  () => projectMembers.value.find((person) => person.id === selectedPerson.value)?.nickname ?? '',
);

/** 日差价（元/天）：考勤工资 − 实际工资，负数当作没有（那是实际更高，不该倒扣）。 */
const deductionDifferenceValue = computed(() => {
  const info = deductionInfo.value;
  if (!info?.dailyWage || info.actualWage === null) return 0;
  return round1(Math.max(0, info.dailyWage - info.actualWage));
});

/** 差价总额（元）：日差价 × 考勤天数 —— 弹窗里展示「这笔差价是怎么来的」。 */
const deductionDifferenceAmount = computed(() =>
  differenceAmountOf(
    deductionInfo.value?.dailyWage ?? null,
    deductionInfo.value?.actualWage ?? null,
    deductionAttendanceHours.value,
    standardMinutes.value,
  ),
);

const deductionAmountHours = computed(() =>
  deductionHoursOf(deductionForm.value.amount, deductionInfo.value?.dailyWage ?? null, standardMinutes.value),
);

const deductionDifferenceHours = computed(() =>
  differenceHoursOf(
    deductionInfo.value?.dailyWage ?? null,
    deductionInfo.value?.actualWage ?? null,
    deductionAttendanceHours.value,
    standardMinutes.value,
  ),
);

const deductionEnabled = computed(
  () => activeSettings.value.deductAmount || activeSettings.value.deductDifference,
);

/** 金额展示：没定薪显示破折号 —— 「0 元」和「没填」是两件事。 */
function money(value: number | null): string {
  return value === null ? '—' : value.toFixed(2);
}

/** 日工资没填时算不出工时：弹窗里直接提示去补，而不是静默扣 0 小时。 */
const deductionWageMissing = computed(() => {
  const info = deductionInfo.value;
  if (!info) return false;
  return !info.dailyWage || info.dailyWage <= 0;
});

function openDeduction(): void {
  if (!selectedPerson.value) {
    ElMessage.warning(t('layout.attendance.personEmpty'));
    return;
  }
  if (!deductionEnabled.value) {
    ElMessage.warning(t('layout.attendance.deduct.disabled'));
    openSettings();
    return;
  }
  deductionForm.value = {
    resignDate: deductionInfo.value?.resignDate ?? '',
    amount: deductionInfo.value?.amount ?? null,
  };
  deductionVisible.value = true;
  if (!deductionInfo.value) void loadDeduction();
}

async function submitDeduction(): Promise<void> {
  const userId = selectedPerson.value;
  if (!userId) return;
  // 有金额就必须有离职日期：否则「扣谁的钱」说不清。两者都空 = 撤销这笔扣除。
  if (!deductionForm.value.resignDate && deductionForm.value.amount !== null) {
    ElMessage.warning(t('layout.attendance.deduct.resignDateRequired'));
    return;
  }

  deductionSaving.value = true;
  try {
    const saved = await saveAttendanceDeduction({
      userId,
      resignDate: deductionForm.value.resignDate,
      amount: deductionForm.value.amount,
    });
    // 就地更新，不必再拉一次全部打卡：只有日期和金额变了。
    if (deductionInfo.value) deductionInfo.value = { ...deductionInfo.value, ...saved };
    else await loadDeduction();
    deductionVisible.value = false;
    ElMessage.success(t('layout.attendance.deduct.saved'));
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    deductionSaving.value = false;
  }
}

// --- 导入钉钉考勤 -----------------------------------------------------------

const importVisible = ref(false);
const importing = ref(false);
const importResult = ref<AttendanceImportResult | null>(null);

/**
 * 三个弹窗统一挂到 body（:append-to-body），原因见 layout.scss「弹窗挂载点」：
 * 不挂出去的话遮罩留在 #app-main 里，滚轮会冒泡到主区把背景滚走，遮罩的宽高
 * 也跟着主区滚动条变，弹窗看着既不居中又能上下移动。挂到 body 后一切跟着视口走，
 * 不需要再手动锁滚动。
 */

/** 覆盖月份按语言拼：中文用顿号，英文用逗号。 */
const replacedMonths = computed(() => {
  const months = importResult.value?.months ?? [];
  return months.join(String(locale.value).startsWith('zh') ? '、' : ', ');
});

/** 差异样本里把 userId 换成姓名，省得让人对着一串数字猜是谁。 */
const memberNames = computed(
  () => new Map(members.value.map((member) => [member.id, member.nickname])),
);

/** 文件内容与库里完全一致：多半是上传了改之前的那份报表。 */
const importIdentical = computed(() => {
  const diff = importResult.value?.diff;
  if (!diff) return false;
  return diff.added + diff.changed + diff.removed === 0 && diff.unchanged > 0;
});

const importDiffSamples = computed(() => importResult.value?.diff.samples ?? []);

/** 变化天数超过样本上限时，提示还有多少条没列出来。 */
const importDiffMore = computed(() => {
  const diff = importResult.value?.diff;
  return diff ? Math.max(0, diff.changed - diff.samples.length) : 0;
});

function openImport(): void {
  importResult.value = null;
  importVisible.value = true;
}

async function runImport(file: File): Promise<void> {
  if (!/\.(xlsx|xls)$/i.test(file.name)) {
    ElMessage.error(t('layout.attendance.settings.importInvalid'));
    return;
  }
  importing.value = true;
  importResult.value = null;
  try {
    const result = await importDingTalkAttendance(file);
    importResult.value = result;
    ElMessage.success(t('layout.attendance.import.done'));
    // 报表月份和当前查看的月份不一致时自动切过去：否则导完还是一张空日历，
    // 会被当成没导进去。切月份由 watch 触发加载，这里不重复请求。
    const latest = result.months[result.months.length - 1];
    if (latest && !result.months.includes(currentMonthKey())) {
      const [nextYear = year.value, nextMonth = month.value + 1] = latest
        .split('-')
        .map(Number);
      year.value = nextYear;
      month.value = nextMonth - 1;
    } else {
      await loadMonth();
    }
    // 报表换了，扣除的可扣工时也换了：不刷新会按上一次导入的时长扣。
    void loadDeduction();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    importing.value = false;
  }
}

function onReportChange(uploadFile: UploadFile): void {
  const raw = uploadFile.raw;
  if (!raw) return;
  void runImport(raw);
}

// --- 导出模板 ---------------------------------------------------------------

/**
 * 模板存在服务端而不是浏览器：导出在服务端做，模板原件必须在服务端手边。
 * 页面上只拿元信息（名称 / 大小），点导出时再按 id 取用。
 */
const templates = ref<AttendanceTemplateItem[]>([]);
const templateLoading = ref(false);
const templateUploading = ref(false);

async function loadTemplates(): Promise<void> {
  templateLoading.value = true;
  try {
    const result = await fetchAttendanceTemplates();
    templates.value = result.list;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    templateLoading.value = false;
  }
}

onMounted(() => {
  void loadTemplates();
});

function formatSize(size: number): string {
  if (size <= 0) return '—';
  return size >= 1024 * 1024
    ? `${(size / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(size / 1024))} KB`;
}

function formatTemplateTime(seconds: number): string {
  if (!seconds) return '—';
  return new Intl.DateTimeFormat(dateLocale.value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(seconds * 1000));
}

async function runTemplateUpload(file: File): Promise<void> {
  if (!/\.xlsx$/i.test(file.name)) {
    ElMessage.error(t('layout.attendance.template.formats'));
    return;
  }
  templateUploading.value = true;
  try {
    const created = await uploadAttendanceTemplate(file);
    templates.value = [created, ...templates.value];
    ElMessage.success(t('layout.attendance.template.uploaded', { name: created.name }));
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    templateUploading.value = false;
  }
}

function onTemplateChange(uploadFile: UploadFile): void {
  const raw = uploadFile.raw;
  if (!raw) return;
  void runTemplateUpload(raw);
}

async function removeTemplate(item: AttendanceTemplateItem): Promise<void> {
  try {
    await ElMessageBox.confirm(
      t('auth.common.confirmDelete'),
      t('layout.attendance.template.deleteTitle', { name: item.name }),
      { type: 'warning' },
    );
  } catch {
    return;
  }
  try {
    await deleteAttendanceTemplate(item.id);
    templates.value = templates.value.filter((template) => template.id !== item.id);
    if (exportTemplateId.value === item.id) exportTemplateId.value = templates.value[0]?.id ?? null;
    ElMessage.success(t('layout.attendance.template.deleted'));
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

// --- 导出考勤 ---------------------------------------------------------------

const exportVisible = ref(false);
const exporting = ref(false);
/** 选中的月份（ElDatePicker 的 months 类型回来的是 Date） */
const exportMonths = ref<Date[]>([]);
const exportTemplateId = ref<number | null>(null);

function monthKeyOf(value: Date): string {
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}`;
}

/**
 * 人员范围跟着页面上的项目筛选走：表格是分包单位交上来的，一个人都不能多。
 * 项目下还没挂人时退回「全部有记录的人」，和服务端的判断保持一致。
 */
const exportScopeHint = computed(() => {
  const project = topProjects.value.find((item) => item.id === selectedProject.value);
  return project && projectMembers.value.length > 0
    ? t('layout.attendance.exportDialog.rangeProject', { name: project.name })
    : t('layout.attendance.exportDialog.rangeAll');
});

function openExport(): void {
  if (templates.value.length === 0) {
    ElMessage.warning(t('layout.attendance.template.empty'));
    openSettings();
    return;
  }
  exportMonths.value = [new Date(year.value, month.value, 1)];
  exportTemplateId.value =
    templates.value.find((item) => item.id === exportTemplateId.value)?.id ?? templates.value[0]!.id;
  exportVisible.value = true;
}

async function submitExport(): Promise<void> {
  // 清空日期选择器时 Element Plus 会给 null，这里统一兜成空数组。
  const months = [...new Set((exportMonths.value ?? []).map(monthKeyOf))].sort();
  if (months.length === 0) {
    ElMessage.warning(t('layout.attendance.exportDialog.monthRequired'));
    return;
  }
  const templateId = exportTemplateId.value;
  if (!templateId) {
    ElMessage.warning(t('layout.attendance.exportDialog.templateRequired'));
    return;
  }

  exporting.value = true;
  try {
    const file = await exportAttendance({
      templateId,
      months,
      projectId: selectedProject.value ?? 0,
      userOrders: exportOrders.value,
      settings: activeSettings.value,
    });
    saveBase64File(file);
    exportVisible.value = false;
    ElMessage.success(t('layout.attendance.exportDialog.success', { name: file.fileName }));

    // 某个月一个人都没有时照样出 sheet，但要当面说清楚，别让人以为导出成功了。
    const emptyMonths = file.peopleByMonth
      .filter((item) => item.people === 0)
      .map((item) => item.month);
    if (emptyMonths.length > 0) {
      ElMessage.warning(
        t('layout.attendance.exportDialog.emptyMonths', { months: emptyMonths.join(' / ') }),
      );
    }
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    exporting.value = false;
  }
}

// --- 人员顺序 ---------------------------------------------------------------

/**
 * 导出表里的行序，按月份分开存。
 *
 * 多个月份导出时每个月是独立的一张 sheet，名单也可能不同（有人只干了某一个月），
 * 所以顺序必须按月记：{ '2026-09': [id...], '2026-10': [...] }。
 * 没排过的月份留空，服务端按「岗位 + 姓名」给默认顺序。
 */
const orderVisible = ref(false);
const orderLoading = ref(false);
const orderPeople = ref<AttendanceExportPersonOption[]>([]);
/** 排序弹窗当前正在排的那一月（YYYY-MM） */
const orderMonth = ref('');
/** 已排过的月份顺序（user id 列表）；没有该月的 key = 用默认顺序 */
const exportOrders = ref<Record<string, number[]>>({});
const dragIndex = ref<number | null>(null);
const dragOverIndex = ref<number | null>(null);

/** 这次要导出哪些月份（YYYY-MM，升序）；排序弹窗的月份下拉也用它。 */
const exportMonthList = computed<string[]>(() =>
  [...new Set((exportMonths.value ?? []).map(monthKeyOf))].sort(),
);

/** 「2026-09」→「2026年9月」，和导出 sheet 名的写法一致。 */
function monthOptionLabel(value: string): string {
  const [yearPart = '', monthPart = ''] = value.split('-');
  return `${yearPart}年${Number(monthPart)}月`;
}

/** 当前这一月是否已经排过（用来给下拉选项打标、控制「恢复默认」是否可点）。 */
const currentMonthOrdered = computed(() => Boolean(exportOrders.value[orderMonth.value]?.length));

/** 把已排好的顺序套回名单；名单里新出现的人（当月新增）接在末尾。 */
function applySavedOrder(
  list: AttendanceExportPersonOption[],
  order: number[],
): AttendanceExportPersonOption[] {
  if (order.length === 0) return list;
  const ranks = new Map(order.map((id, index) => [id, index]));
  return list
    .map((person, index) => ({ person, index }))
    .sort((a, b) => {
      const rankA = ranks.get(a.person.id) ?? Number.MAX_SAFE_INTEGER;
      const rankB = ranks.get(b.person.id) ?? Number.MAX_SAFE_INTEGER;
      return rankA - rankB || a.index - b.index;
    })
    .map((item) => item.person);
}

/** 只问当前这一月的人：换月份就是换名单，混在一起问会让两个人月的人挤在一张单子上。 */
async function loadOrderPeople(): Promise<void> {
  const month = orderMonth.value;
  if (!month) {
    orderPeople.value = [];
    return;
  }
  orderLoading.value = true;
  try {
    const result = await fetchAttendanceExportPeople({
      months: [month],
      projectId: selectedProject.value ?? 0,
    });
    orderPeople.value = applySavedOrder(result.people, exportOrders.value[month] ?? []);
  } catch (error) {
    orderPeople.value = [];
    ElMessage.error((error as Error).message);
  } finally {
    orderLoading.value = false;
  }
}

function openOrderDialog(): void {
  const months = exportMonthList.value;
  if (months.length === 0) {
    ElMessage.warning(t('layout.attendance.exportDialog.monthRequired'));
    return;
  }
  // 上次排过的月份还在所选范围里就接着排它，否则从第一个月开始。
  orderMonth.value = months.includes(orderMonth.value) ? orderMonth.value : months[0]!;
  orderVisible.value = true;
  void loadOrderPeople();
}

/** 名单一变就把「这一月」的顺序记下来，关掉弹窗也不用再点保存。 */
function persistOrder(): void {
  const month = orderMonth.value;
  if (!month) return;
  // 整个对象换掉，computed / 子组件才会看到变化。
  exportOrders.value = {
    ...exportOrders.value,
    [month]: orderPeople.value.map((person) => person.id),
  };
}

type OrderSortKey = 'name' | 'position';
/** 中文按拼音排：默认的码位序会把「张」排到「安」前面，看着像没排。 */
const orderCollator = new Intl.Collator('zh-Hans-CN');

function sortOrderPeople(key: OrderSortKey, direction: 1 | -1): void {
  orderPeople.value = [...orderPeople.value].sort((a, b) => {
    const primary = orderCollator.compare(a[key] || '', b[key] || '');
    // 同岗位的按姓名排，同名的按 id 排，保证每次点出来的结果一样。
    const secondary = orderCollator.compare(a.name, b.name) || a.id - b.id;
    return (primary || secondary) * direction;
  });
  persistOrder();
}

function moveOrderPerson(from: number, to: number): void {
  const total = orderPeople.value.length;
  if (from === to || from < 0 || from >= total || to < 0 || to >= total) return;
  const list = [...orderPeople.value];
  const [item] = list.splice(from, 1);
  if (!item) return;
  list.splice(to, 0, item);
  orderPeople.value = list;
  persistOrder();
}

function onOrderDragStart(index: number, event: DragEvent): void {
  dragIndex.value = index;
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  // Firefox 不写数据就不肯开始拖，随便塞个值。
  event.dataTransfer.setData('text/plain', String(index));
}

function onOrderDragOver(index: number): void {
  if (dragIndex.value !== null && dragIndex.value !== index) dragOverIndex.value = index;
}

function onOrderDragLeave(index: number): void {
  if (dragOverIndex.value === index) dragOverIndex.value = null;
}

function onOrderDrop(index: number): void {
  if (dragIndex.value !== null) moveOrderPerson(dragIndex.value, index);
  onOrderDragEnd();
}

function onOrderDragEnd(): void {
  dragIndex.value = null;
  dragOverIndex.value = null;
}

/** 恢复默认顺序：只清当前这一月，别的月份排好的不动。 */
function resetOrder(): void {
  const month = orderMonth.value;
  if (!month) return;
  if (exportOrders.value[month]) {
    // 解构排除而不是 delete：动态 key 的 delete 会被 lint 拦下。
    const { [month]: _removed, ...rest } = exportOrders.value;
    exportOrders.value = rest;
  }
  void loadOrderPeople();
}

/** 换月份就是换一份名单：重新问服务端要人，再套这一月自己的顺序。 */
function onOrderMonthChange(): void {
  void loadOrderPeople();
}

// 换项目就是另一批人，上一份顺序留着只会把人排错位，直接回到默认。
watch(selectedProject, () => {
  exportOrders.value = {};
});
</script>

<template>
  <div>
    <!-- 工具条分两组：筛选项（项目 / 人员）与操作（导入 / 导出 / 批量修改 / 设置）。
         宽屏仍是一整行；手机上两组各占一行，组内元素等分宽度。 -->
    <div class="nomi-page-toolbar nomi-page-toolbar--end attendance-toolbar">
      <div class="attendance-filters">
        <label class="attendance-filter">
          <span>{{ t('layout.attendance.project') }}</span>
          <ElSelect
            v-model="selectedProject"
            class="attendance-project-select"
            :loading="projectLoading"
            :placeholder="t('layout.attendance.projectEmpty')"
          >
            <ElOption
              v-for="project in topProjects"
              :key="project.id"
              :label="project.name"
              :value="project.id"
            />
          </ElSelect>
        </label>
        <label class="attendance-filter">
          <span>{{ t('layout.attendance.person') }}</span>
          <!-- 人员可以点选，也可以直接敲姓名过滤（回车选第一个）：
               项目下几十上百号人时，翻列表比打字慢得多。搜索范围就是当前项目的人，
               不跨项目 —— 人员列表本来就按项目收窄，跨项目找人要换项目。 -->
          <ElSelect
            v-model="selectedPerson"
            class="attendance-person-select"
            :loading="projectLoading"
            filterable
            default-first-option
            :placeholder="t('layout.attendance.personEmpty')"
          >
            <template #prefix>
              <NomiIcon name="search" :size="14" class="attendance-person-search-icon" />
            </template>
            <ElOption
              v-for="person in projectMembers"
              :key="person.id"
              :label="person.nickname"
              :value="person.id"
            />
          </ElSelect>
        </label>
      </div>
      <div class="attendance-actions">
        <button type="button" class="nomi-btn" @click="openImport">
          <NomiIcon name="upload" :size="15" />{{ t('layout.attendance.import.button') }}
        </button>
        <button type="button" class="nomi-btn nomi-btn--primary" @click="openExport">
          <NomiIcon name="external" :size="15" />{{ t('layout.attendance.export') }}
        </button>
        <button type="button" class="nomi-btn" @click="openBatch">
          <NomiIcon name="sliders" :size="15" />{{ t('layout.attendance.batch.button') }}
        </button>
        <button type="button" class="nomi-btn" @click="openDeduction">
          <NomiIcon name="wallet" :size="15" />{{ t('layout.attendance.deduct.button') }}
        </button>
        <button type="button" class="nomi-btn" @click="openSettings">
          <NomiIcon name="settings" :size="15" />{{ t('layout.attendance.settings.button') }}
        </button>
      </div>
    </div>

    <div class="nomi-grid nomi-grid--4">
      <div v-for="stat in stats" :key="stat.key" class="page-content nomi-stat">
        <div class="nomi-stat-top">
          <span class="nomi-stat-label">{{ t(`layout.attendance.stats.${stat.key}`) }}</span>
          <span class="nomi-stat-icon"><NomiIcon :name="stat.icon" :size="19" /></span>
        </div>
        <strong class="nomi-stat-value">{{ stat.value }}</strong>
      </div>
    </div>

    <section class="page-content attendance-content" :class="{ 'is-loading': monthLoading }">
      <div class="nomi-panel-head attendance-panel-head">
        <h2>{{ t('layout.menu.attendance') }}</h2>
        <div class="attendance-month-nav">
          <button type="button" class="nomi-btn attendance-nav-btn" @click="shiftMonth(-1)">
            <NomiIcon name="chevron-left" :size="15" />
          </button>
          <strong>{{ monthLabel }}</strong>
          <button type="button" class="nomi-btn attendance-nav-btn" @click="shiftMonth(1)">
            <NomiIcon name="chevron-right" :size="15" />
          </button>
          <button type="button" class="nomi-btn" @click="goToday">
            {{ t('layout.attendance.today') }}
          </button>
        </div>
      </div>

      <div class="attendance-legend">
        <span v-for="status in statuses" :key="status" class="nomi-tag" :class="statusTag(status)">
          {{ t(`layout.attendance.filters.${status}`) }}
        </span>
        <span v-if="activeSettings.deductAmount" class="nomi-tag nomi-tag--deduct-amount">
          {{ t('layout.attendance.hours.deduct-amount') }}
        </span>
        <span v-if="activeSettings.deductDifference" class="nomi-tag nomi-tag--deduct-difference">
          {{ t('layout.attendance.hours.deduct-difference') }}
        </span>
        <span class="attendance-hours-total">
          {{
            t('layout.attendance.hours.summary', {
              total: monthHours.total.toFixed(1),
              overtime: monthHours.overtime.toFixed(1),
              average: monthHours.average.toFixed(1),
            })
          }}
        </span>
        <span v-if="deductionTotals.total > 0" class="attendance-hours-total attendance-hours-deduct">
          {{
            t('layout.attendance.hours.deductedSummary', {
              total: deductionTotals.total.toFixed(1),
              amount: deductionTotals.amount.toFixed(1),
              difference: deductionTotals.difference.toFixed(1),
            })
          }}
        </span>
      </div>

      <div class="attendance-weekdays">
        <span v-for="day in weekdays" :key="day" class="attendance-weekday">
          {{ t(`layout.attendance.weekdays.${day}`) }}
        </span>
      </div>

      <div class="attendance-grid">
        <div
          v-for="(day, index) in calendarDays"
          :key="index"
          class="attendance-day"
          :class="{
            'is-outside': !day.inMonth,
            'is-today': day.isToday,
            'is-clickable': day.inMonth,
            'is-deduct-amount': day.deductions.some((item) => item.kind === 'amount'),
            'is-deduct-difference': day.deductions.some((item) => item.kind === 'difference'),
          }"
          :tabindex="day.inMonth ? 0 : -1"
          @click="openDayDetail(day)"
          @keydown.enter="openDayDetail(day)"
        >
          <span class="attendance-day-num">{{ day.date }}</span>
          <template v-if="day.inMonth && day.record">
            <span class="nomi-tag" :class="statusTag(day.record.status)">
              {{ t(`layout.attendance.filters.${day.record.status}`) }}
            </span>
            <span v-if="day.record.punches.length" class="attendance-day-time">
              {{ day.record.checkIn }} - {{ day.record.checkOut }}
            </span>
            <span
              v-if="day.hours > 0 || day.overtime > 0 || day.deductions.length"
              class="attendance-day-meta"
            >
              <span v-if="day.hours > 0 || day.overtime > 0" class="attendance-day-hours">
                <span v-if="day.hours > 0" :class="{ 'is-manual': day.hoursManual }">
                  {{ day.hours.toFixed(1) }}{{ t('layout.attendance.hours.short') }}
                </span>
                <em
                  v-if="day.overtime > 0"
                  class="attendance-day-overtime"
                  :class="{ 'is-manual': day.overtimeManual }"
                  :title="
                    t('layout.attendance.hours.overtime', {
                      hours: day.overtime.toFixed(1),
                    })
                  "
                >
                  +{{ day.overtime.toFixed(1) }}{{ t('layout.attendance.hours.short') }}
                </em>
              </span>
              <!-- 离职扣除：扣金额红、扣差价紫，同一格两种都有就两条并排。 -->
              <span v-if="day.deductions.length" class="attendance-day-deduct">
                <em
                  v-for="item in day.deductions"
                  :key="item.kind"
                  :class="`is-${item.kind}`"
                  :title="
                    t('layout.attendance.hours.deducted', {
                      kind: t(`layout.attendance.hours.deduct-${item.kind}`),
                      hours: item.hours.toFixed(1),
                    })
                  "
                >
                  −{{ item.hours.toFixed(1) }}{{ t('layout.attendance.hours.short') }}
                </em>
              </span>
            </span>
          </template>
          <span v-else-if="day.inMonth && hasMonthData" class="attendance-day-rest">
            {{ t('layout.attendance.rest') }}
          </span>
        </div>
      </div>

      <p v-if="!hasMonthData && !monthLoading" class="attendance-empty">
        {{ t('layout.attendance.import.emptyMonth') }}
      </p>
    </section>

    <ElDialog
      v-model="importVisible"
      :title="t('layout.attendance.import.title')"
      :width="isMobile ? '94%' : '560px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <ElUpload
        class="settings-upload"
        drag
        action="#"
        accept=".xls,.xlsx"
        :auto-upload="false"
        :show-file-list="false"
        :on-change="onReportChange"
      >
        <div class="upload-inner">
          <span class="upload-icon"><NomiIcon name="upload" :size="22" /></span>
          <p class="upload-text">{{ t('layout.attendance.settings.importHint') }}</p>
          <p class="upload-sub">{{ t('layout.attendance.settings.importFormats') }}</p>
        </div>
      </ElUpload>

      <p v-if="importing" class="import-line">{{ t('layout.attendance.import.working') }}</p>

      <div v-if="importResult" class="import-result">
        <p class="import-line">
          {{
            t('layout.attendance.import.matched', {
              people: importResult.matchedPeople,
              days: importResult.importedDays,
            })
          }}
        </p>
        <p v-if="importResult.matchedPeople > 0" class="import-line">
          {{
            t('layout.attendance.import.diff', {
              total: importResult.importedDays,
              changed: importResult.diff.changed,
              added: importResult.diff.added,
              removed: importResult.diff.removed,
              unchanged: importResult.diff.unchanged,
            })
          }}
        </p>
        <p v-if="importIdentical" class="import-line import-line--warn">
          {{ t('layout.attendance.import.diffSame') }}
        </p>
        <div v-if="importDiffSamples.length" class="import-diff">
          <h4 class="import-subtitle">{{ t('layout.attendance.import.diffSampleTitle') }}</h4>
          <ul class="import-diff-list">
            <li
              v-for="(sample, index) in importDiffSamples"
              :key="`${sample.userId}-${sample.workDate}-${index}`"
            >
              <strong>{{ memberNames.get(sample.userId) ?? `#${sample.userId}` }}</strong>
              <span class="import-diff-date">{{ sample.workDate.slice(5) }}</span>
              <code>{{ sample.before }}</code>
              <em>→</em>
              <code class="import-diff-after">{{ sample.after }}</code>
            </li>
          </ul>
          <p v-if="importDiffMore" class="import-hint">
            {{ t('layout.attendance.import.diffMore', { count: importDiffMore }) }}
          </p>
        </div>
        <p v-if="importResult.invalidRows" class="import-line import-line--muted">
          {{ t('layout.attendance.import.invalidRows', { count: importResult.invalidRows }) }}
        </p>
        <p v-if="importResult.range" class="import-line import-line--muted">
          {{
            t('layout.attendance.import.range', {
              from: importResult.range.from,
              to: importResult.range.to,
            })
          }}
        </p>
        <!-- 报表没有「原始记录」表时，数据是从「打卡时间」的格子里一格一天切出来的 -->
        <p v-if="importResult.source === 'grid'" class="import-line import-line--muted">
          {{ t('layout.attendance.import.gridSource') }}
        </p>
        <p
          v-if="importResult.matchedPeople > 0 && importResult.months.length"
          class="import-line import-line--muted"
        >
          {{ t('layout.attendance.import.replaced', { months: replacedMonths }) }}
        </p>
        <template v-if="importResult.unmatched.length">
          <h4 class="import-subtitle">
            {{ t('layout.attendance.import.unmatched', { count: importResult.unmatched.length }) }}
          </h4>
          <ul class="import-unmatched">
            <li v-for="person in importResult.unmatched" :key="`${person.name}-${person.idCard}`">
              <strong>{{ person.name }}</strong>
              <span class="import-id">{{ person.idCard }}</span>
              <em>
                {{
                  person.rows
                    ? t('layout.attendance.import.rows', { count: person.rows })
                    : t('layout.attendance.import.noPunch')
                }}
              </em>
            </li>
          </ul>
          <p class="import-hint">{{ t('layout.attendance.import.unmatchedHint') }}</p>
        </template>
      </div>

      <template #footer>
        <ElButton @click="importVisible = false">{{ t('auth.common.close') }}</ElButton>
      </template>
    </ElDialog>

    <!--
      设置从右侧展开，和日志详情同一个路数：三块内容（时间规则 / 判定规则 / 导出模板）
      竖着叠起来比一屏还高，做成居中弹窗就得在弹窗里再套一根滚动条，上下留白还被啃掉。
      抽屉的高度就是视口高度，内容自己滚，底部「重置 / 取消 / 保存」始终钉在底边。
    -->
    <ElDrawer
      v-model="settingsVisible"
      class="nomi-attendance-settings"
      :title="t('layout.attendance.settings.title')"
      :size="isMobile ? '94%' : '600px'"
      append-to-body
      destroy-on-close
    >
      <div class="attendance-settings-section">
        <h3 class="settings-section-title">{{ t('layout.attendance.settings.timeTitle') }}</h3>
        <div class="time-rule-head">
          <span />
          <span>{{ t('layout.attendance.settings.time') }}</span>
          <span class="time-spacer" aria-hidden="true" />
          <span>{{ t('layout.attendance.settings.late') }}</span>
          <span>{{ t('layout.attendance.settings.early') }}</span>
        </div>
        <div v-for="rule in draftSettings.rules" :key="rule.key" class="time-rule-row">
          <span class="time-rule-label">{{ t(`layout.attendance.settings.${rule.key}`) }}</span>
          <ElTimeSelect
            v-model="rule.time"
            class="time-picker"
            start="00:00"
            step="00:15"
            end="23:45"
            placeholder="HH:mm"
          />
          <span class="time-spacer" aria-hidden="true" />
          <span class="time-number">
            <!-- 表头在窄屏会整行隐藏，迟到/早退改用行内小字标签，否则两排数字分不清谁是谁。 -->
            <em class="time-number-label">{{ t('layout.attendance.filters.late') }}</em>
            <ElInputNumber v-model="rule.late" :min="0" :max="240" controls-position="right" />
            <span class="time-unit">{{ t('layout.attendance.settings.minute') }}</span>
          </span>
          <span class="time-number">
            <em class="time-number-label">{{ t('layout.attendance.filters.early') }}</em>
            <ElInputNumber v-model="rule.early" :min="0" :max="240" controls-position="right" />
            <span class="time-unit">{{ t('layout.attendance.settings.minute') }}</span>
          </span>
        </div>
        <p class="time-hint">{{ t('layout.attendance.settings.overtimeHint') }}</p>
      </div>

      <div class="attendance-settings-section">
        <h3 class="settings-section-title">{{ t('layout.attendance.rules.title') }}</h3>
        <!-- 说明收进勾选框后面的图标：三条规则各带一行小字会把这块撑成半屏，
             而它们属于「勾之前才需要确认」的补充，不是每次开弹窗都要读的信息。 -->
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.singlePunchCounts">
            {{ t('layout.attendance.rules.single') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.attendance.rules.singleHint')" />
            </span>
          </ElCheckbox>
        </div>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.missingMiddleCounts">
            {{ t('layout.attendance.rules.missingMiddle') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.attendance.rules.missingMiddleHint')" />
            </span>
          </ElCheckbox>
        </div>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.middleOnlyCounts">
            {{ t('layout.attendance.rules.middleOnly') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.attendance.rules.middleOnlyHint')" />
            </span>
          </ElCheckbox>
        </div>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.lateStayCounts">
            {{ t('layout.attendance.rules.lateStay') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.attendance.rules.lateStayHint')" />
            </span>
          </ElCheckbox>
        </div>
      </div>

      <!-- 离职扣除是两个「要不要扣」的开关；具体扣多少钱在考勤页按人填（工具栏「离职扣除」）。 -->
      <div class="attendance-settings-section">
        <h3 class="settings-section-title">{{ t('layout.attendance.deduct.title') }}</h3>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.deductAmount">
            {{ t('layout.attendance.rules.deductAmount') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.attendance.rules.deductAmountHint')" />
            </span>
          </ElCheckbox>
        </div>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.deductDifference">
            {{ t('layout.attendance.rules.deductDifference') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.attendance.rules.deductDifferenceHint')" />
            </span>
          </ElCheckbox>
        </div>
      </div>

      <div class="attendance-settings-section">
        <h3 class="settings-section-title">{{ t('layout.attendance.template.title') }}</h3>
        <p class="template-hint">{{ t('layout.attendance.template.hint') }}</p>
        <div class="template-upload">
          <ElUpload
            action="#"
            accept=".xlsx"
            multiple
            :auto-upload="false"
            :show-file-list="false"
            :disabled="templateUploading"
            :on-change="onTemplateChange"
          >
            <ElButton :loading="templateUploading">
              {{ t('layout.attendance.template.upload') }}
            </ElButton>
          </ElUpload>
          <span class="template-hint">{{ t('layout.attendance.template.formats') }}</span>
        </div>

        <ul v-if="templates.length" class="template-list">
          <li v-for="item in templates" :key="item.id" class="template-item">
            <span class="template-name" :title="item.fileName">{{ item.name }}</span>
            <em class="template-meta">
              {{ formatSize(item.size) }} · {{ formatTemplateTime(item.createTime) }}
            </em>
            <button type="button" class="nomi-btn template-remove" @click="removeTemplate(item)">
              {{ t('auth.action.delete') }}
            </button>
          </li>
        </ul>
        <p v-else-if="!templateLoading" class="template-hint">
          {{ t('layout.attendance.template.empty') }}
        </p>
      </div>

      <template #footer>
        <ElButton @click="resetSettings">{{ t('layout.attendance.settings.reset') }}</ElButton>
        <ElButton @click="settingsVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" @click="saveSettings">{{ t('auth.common.save') }}</ElButton>
      </template>
    </ElDrawer>

    <ElDialog
      v-model="exportVisible"
      :title="t('layout.attendance.exportDialog.title')"
      :width="isMobile ? '94%' : '560px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <div class="attendance-settings-section">
        <!-- 说明收进标题后面的图标；顺序按钮贴在标题行右侧 —— 它改的是整张表的行序，
             属于「这次导出」的设置，和月份放在一起才找得到。 -->
        <div class="section-head">
          <h3 class="settings-section-title">
            {{ t('layout.attendance.exportDialog.months') }}
            <NomiFieldTip :content="t('layout.attendance.exportDialog.monthsHint')" />
          </h3>
          <ElButton link type="primary" class="section-action" @click="openOrderDialog">
            <NomiIcon name="sort" :size="14" />
            {{ t('layout.attendance.exportDialog.reorder') }}
          </ElButton>
        </div>
        <ElDatePicker
          v-model="exportMonths"
          type="months"
          multiple
          class="export-month-picker"
          :placeholder="t('layout.attendance.exportDialog.monthsPlaceholder')"
        />
      </div>

      <div class="attendance-settings-section">
        <div class="section-head">
          <h3 class="settings-section-title">
            {{ t('layout.attendance.exportDialog.template') }}
            <NomiFieldTip :content="t('layout.attendance.exportDialog.templateHint')" />
          </h3>
        </div>
        <ElSelect v-model="exportTemplateId" class="export-template-select">
          <ElOption
            v-for="item in templates"
            :key="item.id"
            :label="item.name"
            :value="item.id"
          />
        </ElSelect>
      </div>

      <p class="template-hint export-scope">{{ exportScopeHint }}</p>

      <template #footer>
        <ElButton @click="exportVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="exporting" @click="submitExport">
          {{ t('layout.attendance.exportDialog.confirm') }}
        </ElButton>
      </template>
    </ElDialog>

    <!--
      离职扣除：一笔钱 → 几个工时，从最后一次考勤往前扣。
      预览用草稿里的金额实时算，保存前就能看到「扣到哪几天、还剩多少没扣完」。
    -->
    <ElDialog
      v-model="deductionVisible"
      :title="t('layout.attendance.deduct.title')"
      :width="isMobile ? '94%' : '560px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <div v-loading="deductionLoading" class="deduct-body">
        <p class="deduct-person">
          <NomiIcon name="user" :size="14" />
          <strong>{{ deductionPersonName }}</strong>
        </p>

        <label class="deduct-field">
          <span>{{ t('layout.attendance.deduct.resignDate') }}</span>
          <ElDatePicker
            v-model="deductionForm.resignDate"
            class="deduct-date"
            type="date"
            value-format="YYYY-MM-DD"
            :placeholder="t('layout.attendance.deduct.resignDatePlaceholder')"
          />
        </label>

        <div class="deduct-wages">
          <span>
            {{ t('layout.attendance.deduct.dailyWage') }}
            <strong>{{ money(deductionInfo?.dailyWage ?? null) }}</strong>
          </span>
          <span>
            {{ t('layout.attendance.deduct.actualWage') }}
            <strong>{{ money(deductionInfo?.actualWage ?? null) }}</strong>
          </span>
          <span>
            {{ t('layout.attendance.deduct.attendanceHours') }}
            <strong>{{ deductionAttendanceHours.toFixed(1) }}</strong>
            <em class="deduct-days">
              （{{ t('layout.attendance.deduct.attendanceDays', { days: deductionAttendanceDays.toFixed(1) }) }}）
            </em>
          </span>
        </div>
        <p v-if="deductionWageMissing" class="deduct-warn">
          {{ t('layout.attendance.deduct.wageMissing') }}
        </p>

        <label class="deduct-field">
          <span>{{ t('layout.attendance.deduct.amount') }}</span>
          <ElInputNumber
            v-model="deductionForm.amount"
            class="deduct-amount"
            :min="0"
            :max="9999999999.99"
            :precision="2"
            :step="50"
            controls-position="right"
            :value-on-clear="null"
            :placeholder="t('layout.attendance.deduct.amountPlaceholder')"
          />
        </label>
        <p class="deduct-hint">{{ t('layout.attendance.deduct.amountHint') }}</p>

        <div class="deduct-preview">
          <h4 class="deduct-preview-title">{{ t('layout.attendance.deduct.previewTitle') }}</h4>
          <ul v-if="deductionPreview" class="deduct-preview-list">
            <li v-if="activeSettings.deductAmount">
              <span>{{ t('layout.attendance.hours.deduct-amount') }}</span>
              <em>
                {{
                  t('layout.attendance.deduct.amountHours', {
                    hours: deductionAmountHours.toFixed(1),
                  })
                }}
              </em>
            </li>
            <li v-if="activeSettings.deductDifference">
              <span>{{ t('layout.attendance.hours.deduct-difference') }}</span>
              <em>
                {{
                  t('layout.attendance.deduct.differenceHours', {
                    hours: deductionDifferenceHours.toFixed(1),
                    diff: deductionDifferenceValue.toFixed(2),
                    days: deductionAttendanceDays.toFixed(1),
                    amount: deductionDifferenceAmount.toFixed(2),
                  })
                }}
              </em>
            </li>
            <li v-if="deductionPreview.startDate" class="deduct-preview-range">
              <span>{{ t('layout.attendance.deduct.startDate') }}</span>
              <em>{{ deductionPreview.startDate }}</em>
            </li>
            <li class="deduct-preview-range">
              <span>{{ t('layout.attendance.deduct.deducted') }}</span>
              <em>
                {{
                  t('layout.attendance.deduct.deductedHours', {
                    total: deductionPreview.deductedHours.toFixed(1),
                    amount: deductionPreview.amountHours.toFixed(1),
                    difference: deductionPreview.differenceHours.toFixed(1),
                  })
                }}
              </em>
            </li>
          </ul>
          <p v-else class="deduct-empty">{{ t('layout.attendance.deduct.empty') }}</p>
          <p v-if="deductionPreview && deductionPreview.unallocatedHours > 0" class="deduct-warn">
            {{
              t('layout.attendance.deduct.unallocated', {
                hours: deductionPreview.unallocatedHours.toFixed(1),
              })
            }}
          </p>
        </div>
      </div>

      <template #footer>
        <ElButton @click="deductionVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="deductionSaving" @click="submitDeduction">
          {{ t('auth.common.save') }}
        </ElButton>
      </template>
    </ElDialog>

    <!--
      人员顺序：只排「这次导出会出现的那些人」，名单由服务端按月份 + 项目算。
      四个排序按钮只是把名单一键排好，排完照样能拖、能逐行上移下移 ——
      分包名单常按班组站队，字典序排出来反而没法直接用。
    -->
    <ElDialog
      v-model="orderVisible"
      :title="t('layout.attendance.exportDialog.orderTitle')"
      :width="isMobile ? '94%' : '520px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <!--
        多月导出时每个月是一张独立的表，名单也可能不一样（有人只干了某一个月），
        所以顺序按月排：先选月份，再排这一月的人。单月导出没什么可选的，就不显示。
      -->
      <div v-if="exportMonthList.length > 1" class="order-month">
        <span class="order-month-label">
          {{ t('layout.attendance.exportDialog.orderMonth') }}
          <NomiFieldTip :content="t('layout.attendance.exportDialog.orderMonthHint')" />
        </span>
        <ElSelect v-model="orderMonth" class="order-month-select" @change="onOrderMonthChange">
          <ElOption
            v-for="monthOption in exportMonthList"
            :key="monthOption"
            :label="monthOptionLabel(monthOption)"
            :value="monthOption"
          >
            <span class="order-option">
              <span>{{ monthOptionLabel(monthOption) }}</span>
              <em v-if="exportOrders[monthOption]?.length" class="order-option-flag">
                {{ t('layout.attendance.exportDialog.orderCustomized') }}
              </em>
            </span>
          </ElOption>
        </ElSelect>
      </div>

      <div class="order-sorters">
        <div class="order-sort">
          <span class="order-sort-label">{{ t('layout.attendance.exportDialog.orderByName') }}</span>
          <ElButtonGroup size="small">
            <ElButton @click="sortOrderPeople('name', 1)">
              {{ t('layout.attendance.exportDialog.orderAsc') }}
            </ElButton>
            <ElButton @click="sortOrderPeople('name', -1)">
              {{ t('layout.attendance.exportDialog.orderDesc') }}
            </ElButton>
          </ElButtonGroup>
        </div>
        <div class="order-sort">
          <span class="order-sort-label">{{ t('layout.attendance.exportDialog.orderByPosition') }}</span>
          <ElButtonGroup size="small">
            <ElButton @click="sortOrderPeople('position', 1)">
              {{ t('layout.attendance.exportDialog.orderAsc') }}
            </ElButton>
            <ElButton @click="sortOrderPeople('position', -1)">
              {{ t('layout.attendance.exportDialog.orderDesc') }}
            </ElButton>
          </ElButtonGroup>
        </div>
      </div>

      <div class="order-meta">
        <p class="order-hint">{{ t('layout.attendance.exportDialog.orderHint') }}</p>
        <span class="order-count">
          <em v-if="orderMonth" class="order-month-badge">{{ monthOptionLabel(orderMonth) }}</em>
          <template v-if="orderPeople.length">
            {{ t('layout.attendance.exportDialog.orderCount', { count: orderPeople.length }) }}
          </template>
        </span>
      </div>

      <div v-loading="orderLoading" class="order-body">
        <ul v-if="orderPeople.length" class="order-list">
          <li
            v-for="(person, index) in orderPeople"
            :key="person.id"
            class="order-item"
            :class="{
              'is-dragging': dragIndex === index,
              'is-target': dragOverIndex === index && dragIndex !== index,
            }"
            draggable="true"
            @dragstart="onOrderDragStart(index, $event)"
            @dragover.prevent="onOrderDragOver(index)"
            @dragleave="onOrderDragLeave(index)"
            @drop.prevent="onOrderDrop(index)"
            @dragend="onOrderDragEnd"
          >
            <span class="order-grip" aria-hidden="true"><NomiIcon name="menu" :size="14" /></span>
            <span class="order-no">{{ index + 1 }}</span>
            <span class="order-name">{{ person.name }}</span>
            <em class="order-position">{{ person.position || '—' }}</em>
            <span class="order-moves">
              <button
                type="button"
                class="order-move"
                :disabled="index === 0"
                :aria-label="t('layout.attendance.exportDialog.orderMoveUp')"
                @click="moveOrderPerson(index, index - 1)"
              >
                <NomiIcon name="chevron-up" :size="14" />
              </button>
              <button
                type="button"
                class="order-move"
                :disabled="index === orderPeople.length - 1"
                :aria-label="t('layout.attendance.exportDialog.orderMoveDown')"
                @click="moveOrderPerson(index, index + 1)"
              >
                <NomiIcon name="chevron-down" :size="14" />
              </button>
            </span>
          </li>
        </ul>
        <p v-else-if="!orderLoading" class="order-empty">
          {{ t('layout.attendance.exportDialog.orderEmpty') }}
        </p>
      </div>

      <template #footer>
        <ElButton :disabled="!currentMonthOrdered" @click="resetOrder">
          {{ t('layout.attendance.exportDialog.orderReset') }}
        </ElButton>
        <ElButton type="primary" @click="orderVisible = false">
          {{ t('auth.common.close') }}
        </ElButton>
      </template>
    </ElDialog>

    <!--
      批量修改：一天一天点开改，补一周工时就要点七次。这里把当月有记录的天列成一张表，
      既能逐行改，也能按日期区间一次填成同一个值（比如整周都记 8 小时）。
      只改「记多少小时」，打卡记录和状态仍按打卡算 —— 和单日详情同一个口径。
    -->
    <ElDialog
      v-model="batchVisible"
      :title="t('layout.attendance.batch.title')"
      :width="isMobile ? '94%' : '720px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <div class="batch-head">
        <p class="batch-scope">
          <NomiIcon name="user" :size="14" />
          <strong>{{ batchPersonName }}</strong>
          <em>·</em>
          <span>{{ monthLabel }}</span>
        </p>
        <span class="batch-summary">
          {{ t('layout.attendance.batch.summary', { count: batchChanges.length }) }}
        </span>
      </div>

      <section class="batch-fill">
        <h4 class="batch-fill-title">
          {{ t('layout.attendance.batch.fillTitle') }}
          <NomiFieldTip :content="t('layout.attendance.batch.fillHint')" />
        </h4>
        <div class="batch-fill-fields">
          <label class="batch-field batch-field--range">
            <span>{{ t('layout.attendance.batch.range') }}</span>
            <ElDatePicker
              v-model="batchRange"
              type="daterange"
              class="batch-range-picker"
              :disabled-date="isOutsideMonth"
              :start-placeholder="t('layout.attendance.batch.rangeStart')"
              :end-placeholder="t('layout.attendance.batch.rangeEnd')"
              unlink-panels
            />
          </label>
          <label class="batch-field">
            <span>{{ t('layout.attendance.detail.hours') }}</span>
            <ElInputNumber
              v-model="batchFillHours"
              class="batch-fill-number"
              :min="0"
              :max="24"
              :step="0.5"
              :precision="1"
              :placeholder="t('layout.attendance.batch.keep')"
              controls-position="right"
            />
          </label>
          <label class="batch-field">
            <span>{{ t('layout.attendance.detail.overtime') }}</span>
            <ElInputNumber
              v-model="batchFillOvertime"
              class="batch-fill-number"
              :min="0"
              :max="24"
              :step="0.5"
              :precision="1"
              :placeholder="t('layout.attendance.batch.keep')"
              controls-position="right"
            />
          </label>
          <div class="batch-fill-actions">
            <ElButton size="small" type="primary" plain @click="applyBatchFill('fill')">
              {{ t('layout.attendance.batch.fillApply') }}
            </ElButton>
            <ElButton size="small" text @click="applyBatchFill('auto')">
              {{ t('layout.attendance.batch.fillAuto') }}
            </ElButton>
          </div>
        </div>
      </section>

      <div class="batch-list-head">
        <span>{{ t('layout.attendance.batch.day') }}</span>
        <span>{{ t('layout.attendance.detail.hours') }}</span>
        <span>{{ t('layout.attendance.detail.overtime') }}</span>
        <span aria-hidden="true" />
      </div>

      <ul v-if="batchRows.some((row) => row.hasRecord)" class="batch-list">
        <li
          v-for="row in batchRows"
          :key="row.dateKey"
          class="batch-row"
          :class="{
            'is-weekend': row.weekend,
            'is-empty': !row.hasRecord,
            'is-changed': row.changed,
          }"
        >
          <span class="batch-date">
            <strong>{{ row.dayNumber }}</strong>
            <em class="batch-weekday">{{ t(`layout.attendance.weekdays.${row.weekdayKey}`) }}</em>
            <span v-if="row.status" class="nomi-tag" :class="statusTag(row.status)">
              {{ t(`layout.attendance.filters.${row.status}`) }}
            </span>
            <em v-else class="batch-muted">{{ t('layout.attendance.batch.noRecord') }}</em>
          </span>
          <ElInputNumber
            :model-value="row.hours"
            class="batch-number"
            size="small"
            :min="0"
            :max="24"
            :step="0.5"
            :precision="1"
            :disabled="!row.hasRecord"
            :placeholder="t('layout.attendance.batch.auto')"
            controls-position="right"
            @update:model-value="(value) => setBatchValue(row.dateKey, 'hours', value)"
          />
          <ElInputNumber
            :model-value="row.overtime"
            class="batch-number"
            size="small"
            :min="0"
            :max="24"
            :step="0.5"
            :precision="1"
            :disabled="!row.hasRecord"
            :placeholder="t('layout.attendance.batch.auto')"
            controls-position="right"
            @update:model-value="(value) => setBatchValue(row.dateKey, 'overtime', value)"
          />
          <button
            type="button"
            class="batch-reset"
            :disabled="!row.hasRecord"
            :title="t('layout.attendance.batch.rowAuto')"
            :aria-label="t('layout.attendance.batch.rowAuto')"
            @click="resetBatchRow(row.dateKey)"
          >
            <NomiIcon name="reset" :size="13" />
          </button>
        </li>
      </ul>
      <p v-else class="batch-empty">{{ t('layout.attendance.batch.empty') }}</p>

      <p class="batch-hint">{{ t('layout.attendance.batch.hint') }}</p>

      <template #footer>
        <ElButton @click="batchVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton
          type="primary"
          :loading="batchSaving"
          :disabled="batchChanges.length === 0"
          @click="submitBatch"
        >
          {{ t('layout.attendance.batch.save') }}
        </ElButton>
      </template>
    </ElDialog>

    <ElDialog
      v-model="detailVisible"
      :title="t('layout.attendance.detail.title')"
      :width="isMobile ? '94%' : '760px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <template v-if="activeDetail">
        <div class="detail-head">
          <strong class="detail-date">{{ activeDetail.label }}</strong>
          <span
            v-if="activeDetail.record"
            class="nomi-tag"
            :class="statusTag(activeDetail.record.status)"
          >
            {{ t(`layout.attendance.filters.${activeDetail.record.status}`) }}
          </span>
        </div>

        <div class="detail-cards">
          <div class="detail-card">
            <span>
              {{ t('layout.attendance.detail.hours') }}
              <em v-if="activeOverride?.hours != null" class="detail-manual">
                {{ t('layout.attendance.detail.manual') }}
              </em>
            </span>
            <div v-if="detailEditable" class="detail-input-row">
              <ElInputNumber
                v-model="detailHoursInput"
                :min="0"
                :max="24"
                :step="0.5"
                :precision="1"
                size="small"
                controls-position="right"
              />
              <em>{{ t('layout.attendance.hours.unit') }}</em>
            </div>
            <strong v-else>{{ t('layout.attendance.detail.none') }}</strong>
          </div>
          <div class="detail-card">
            <span>{{ t('layout.attendance.detail.checkIn') }}</span>
            <strong>{{ activeDetail.record?.checkIn || t('layout.attendance.detail.none') }}</strong>
          </div>
          <div class="detail-card">
            <span>{{ t('layout.attendance.detail.checkOut') }}</span>
            <strong>{{ activeDetail.record?.checkOut || t('layout.attendance.detail.none') }}</strong>
          </div>
          <div class="detail-card">
            <span>
              {{ t('layout.attendance.detail.overtime') }}
              <em v-if="activeOverride?.overtime != null" class="detail-manual">
                {{ t('layout.attendance.detail.manual') }}
              </em>
            </span>
            <div v-if="detailEditable" class="detail-input-row">
              <ElInputNumber
                v-model="detailOvertimeInput"
                :min="0"
                :max="24"
                :step="0.5"
                :precision="1"
                size="small"
                controls-position="right"
              />
              <em>{{ t('layout.attendance.hours.unit') }}</em>
            </div>
            <strong v-else>{{ t('layout.attendance.detail.none') }}</strong>
          </div>
        </div>

        <p v-if="detailEditable" class="detail-hint">
          {{ t('layout.attendance.detail.manualHint') }}
        </p>

        <div class="detail-body">
          <section class="detail-col">
            <h4 class="detail-subtitle">
              {{ t('layout.attendance.detail.halves') }}
              <em v-if="activeOverride?.hours != null" class="detail-manual">
                {{ t('layout.attendance.detail.manual') }}
              </em>
            </h4>
            <ul
              v-if="detailHalves.length || activeDetail.record?.overtime || detailOvertimeHours > 0"
              class="detail-list"
            >
              <li v-for="half in detailHalves" :key="`${half.key}-${half.start}`">
                <span class="detail-list-label">
                  {{ t(`layout.attendance.detail.${halfKeys[half.key]}`) }}
                </span>
                <span class="detail-list-range">{{ half.start }} - {{ half.end }}</span>
                <em>{{ (half.minutes / 60).toFixed(1) }} {{ t('layout.attendance.hours.unit') }}</em>
              </li>
              <li v-for="item in activeDeductions" :key="`deduct-${item.kind}`" class="detail-deduct-row">
                <span class="detail-list-label">
                  {{ t(`layout.attendance.hours.deduct-${item.kind}`) }}
                </span>
                <span class="detail-list-range">{{ t('layout.attendance.detail.deduction') }}</span>
                <em class="detail-deduct-value">−{{ item.hours.toFixed(1) }} {{ t('layout.attendance.hours.unit') }}</em>
              </li>
              <li
                v-if="activeDetail.record?.overtime || detailOvertimeHours > 0"
                class="detail-overtime-row"
              >
                <span class="detail-list-label">{{ t('layout.attendance.detail.overtime') }}</span>
                <span class="detail-list-range">
                  <template v-if="activeDetail.record?.overtime">
                    {{ activeDetail.record.overtime.start }} -
                    {{ activeDetail.record.overtime.end }}
                  </template>
                  <template v-else>{{ t('layout.attendance.detail.manual') }}</template>
                </span>
                <span v-if="activeDetail.record?.overtime" class="detail-list-note">
                  {{
                    t('layout.attendance.detail.overtimeActual', {
                      time: activeDetail.record.overtime.actual,
                    })
                  }}
                </span>
                <em>
                  {{ detailOvertimeHours.toFixed(1) }}
                  {{ t('layout.attendance.hours.unit') }}
                </em>
              </li>
            </ul>
            <p v-else class="detail-empty">{{ t('layout.attendance.detail.noHours') }}</p>

            <h4 class="detail-subtitle">{{ t('layout.attendance.detail.standard') }}</h4>
            <ul class="detail-list">
              <li v-for="line in standardLines" :key="line.key">
                <span class="detail-list-label">
                  {{ t(`layout.attendance.detail.${line.key}`) }}
                </span>
                <span class="detail-list-range">{{ line.range }}</span>
                <em>{{ line.tolerance }}</em>
              </li>
            </ul>
          </section>

          <section class="detail-col">
            <h4 class="detail-subtitle">
              {{ t('layout.attendance.detail.punches') }}
              <span class="detail-subtitle-count">
                {{
                  t('layout.attendance.detail.times', {
                    count: activeDetail.record?.punches.length ?? 0,
                  })
                }}
              </span>
            </h4>
            <ul v-if="detailPunches.length" class="detail-list detail-punch-list">
              <li v-for="note in detailPunches" :key="note.time">
                <span class="detail-punch-time">{{ note.time }}</span>
                <span class="detail-list-range">{{ anchorLabel(note.anchor) }}</span>
                <span class="nomi-tag" :class="noteTag(note.state)">{{ noteText(note) }}</span>
              </li>
            </ul>
            <p v-else class="detail-empty">{{ t('layout.attendance.detail.empty') }}</p>
          </section>
        </div>
      </template>

      <template #footer>
        <!-- 恢复放左边：它撤销的是「保存」写进去的人工值，和关闭/保存不是一组动作。 -->
        <div class="detail-footer">
          <ElButton
            v-if="detailEditable"
            :disabled="!hasManualOverride"
            :loading="restoringHours"
            :title="t('layout.attendance.detail.restoreHint')"
            @click="restoreDetailHours"
          >
            {{ t('layout.attendance.detail.restore') }}
          </ElButton>
          <span class="detail-footer-spacer" aria-hidden="true" />
          <ElButton @click="detailVisible = false">{{ t('auth.common.close') }}</ElButton>
          <ElButton
            v-if="detailEditable"
            type="primary"
            :loading="savingHours"
            @click="saveDetailHours"
          >
            {{ t('auth.common.save') }}
          </ElButton>
        </div>
      </template>
    </ElDialog>
  </div>
</template>

<style scoped>
.attendance-content {
  margin-top: 16px;
}

.attendance-content.is-loading {
  opacity: 0.6;
}

/* 工具条里的两组：宽屏并排在同一行，窄屏各占一行（见文末 640px 断点）。 */
.attendance-filters,
.attendance-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.attendance-filter {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--fg-muted);
  font-size: 13px;
}

/* 与其他页面的筛选下拉保持一致：Element Plus 选择器 + 固定宽度。 */
.attendance-project-select {
  width: 190px;
}

/* 人员下拉可输入过滤，比项目下拉宽一点，容得下搜索图标 + 三个字的名字。 */
.attendance-person-select {
  width: 168px;
}

/* 搜索图标：让人一眼看出这个下拉可以直接打字过滤。 */
.attendance-person-search-icon {
  flex-shrink: 0;
  color: var(--fg-muted);
}

.attendance-month-nav {
  display: flex;
  align-items: center;
  gap: 8px;
}

.attendance-month-nav strong {
  min-width: 132px;
  font-size: 13px;
  text-align: center;
}

.attendance-nav-btn {
  padding: 0 9px;
}

.attendance-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 16px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--nomi-border);
}

/* 缺卡用危险色，和「迟到/早退」的橙色区分开。 */
.attendance-legend .nomi-tag--missing,
.attendance-day .nomi-tag--missing {
  color: var(--el-color-danger);
  background: rgb(220 38 38 / 12%);
}

.attendance-weekdays,
.attendance-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 6px;
}

.attendance-weekday {
  padding: 4px 0;
  color: var(--fg-muted);
  font-size: 12px;
  text-align: center;
}

.attendance-day {
  display: flex;
  min-height: 92px;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  background: var(--bg);
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
}

.attendance-day.is-outside {
  opacity: 0.45;
}

.attendance-day.is-today {
  border-color: var(--el-color-primary);
  box-shadow: inset 0 0 0 1px var(--el-color-primary);
}

.attendance-day-num {
  color: var(--fg-muted);
  font-size: 12px;
}

.attendance-day .nomi-tag {
  align-self: flex-start;
}

.attendance-day-time,
.attendance-day-rest {
  color: var(--fg-muted);
  font-size: 11px;
  white-space: nowrap;
}

/* 工时贴在单元格底部，同一行的高度不齐也能对齐。 */
.attendance-day-hours {
  display: flex;
  align-items: baseline;
  gap: 5px;
  color: var(--el-color-primary);
  font-size: 11px;
  font-weight: 600;
}

/* 手动改过的数字用虚线下划标出来，日历上一眼能认出哪几天不是算出来的。 */
.attendance-day-hours .is-manual {
  text-decoration: underline dotted;
  text-underline-offset: 2px;
}

/* 加班用警示色区分：它是额外的、和标准工时不是一回事。 */
.attendance-day-overtime {
  color: var(--el-color-warning);
  font-style: normal;
}

.attendance-hours-total {
  margin-left: auto;
  color: var(--fg-muted);
  font-size: 12px;
}

.attendance-day.is-clickable {
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.attendance-day.is-clickable:hover {
  border-color: var(--el-color-primary);
  box-shadow: 0 2px 10px rgb(0 0 0 / 6%);
}

.attendance-day.is-clickable:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 1px;
}

.detail-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}

.detail-date {
  font-size: 14px;
  font-weight: 600;
}

.detail-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.detail-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  background: var(--bg);
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
}

.detail-card span {
  color: var(--fg-muted);
  font-size: 12px;
}

.detail-card strong {
  font-size: 14px;
  font-weight: 600;
}

/* 可编辑的时长卡：数字框 + 单位。框宽固定，两列卡片对齐不跳。 */
.detail-input-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.detail-input-row :deep(.el-input-number) {
  width: 108px;
}

.detail-input-row em {
  color: var(--fg-muted);
  font-size: 12px;
  font-style: normal;
}

/* 「手动」标记：证明这个数字不是打卡算出来的。 */
.detail-manual {
  margin-left: 6px;
  padding: 0 4px;
  color: var(--el-color-warning);
  font-size: 11px;
  font-style: normal;
  border: 1px solid currentcolor;
  border-radius: 3px;
}

.detail-hint {
  margin: 8px 0 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
}

/* 弹窗底部三颗按钮：恢复靠左，关闭/保存靠右。Element 的 footer 默认右对齐，
   这里用 flex + 撑开的空 span 分开两组，窄屏也不会挤成一行贴边。 */
.detail-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.detail-footer-spacer {
  flex: 1 1 auto;
}

.detail-footer :deep(.el-button + .el-button) {
  margin-left: 0;
}

/* 概览卡下方左右两栏：左「工时构成 + 标准时间」，右「打卡记录」。
   align-items: start 让左栏不被右栏高度撑开。 */
.detail-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 18px;
  align-items: start;
}

.detail-col {
  min-width: 0;
}

.detail-subtitle {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 18px 0 8px;
  font-size: 13px;
  font-weight: 600;
}

/* 栏内首个标题紧接概览卡，不需要重复那段间距。 */
.detail-col > .detail-subtitle:first-child {
  margin-top: 16px;
}

.detail-col .detail-list li {
  gap: 8px;
  padding: 8px 10px;
}

/* 两栏后左栏变窄，标准时间那行「迟到容错 10 分钟 / 早退容错 10 分钟」放不下时
   折到第二行，而不是被挤出框外。打卡记录行高固定，不参与折行。 */
.detail-col .detail-list:not(.detail-punch-list) li {
  flex-wrap: wrap;
  row-gap: 2px;
}

.detail-subtitle-count {
  color: var(--fg-muted);
  font-size: 12px;
  font-weight: 400;
}

.detail-overtime-row {
  background: var(--el-color-warning-light-9, rgb(230 162 60 / 8%));
}

.detail-list {
  margin: 0;
  padding: 0;
  overflow: hidden;
  list-style: none;
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
}

.detail-list li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  font-size: 12px;
}

.detail-list li + li {
  border-top: 1px solid var(--nomi-border);
}

/* 打卡记录不限高、不滚动：条数全展开，弹窗整体跟着变高。 */

.detail-list-label,
.detail-list-range {
  color: var(--fg-muted);
}

.detail-list-range {
  font-family: var(--nomi-font-mono, monospace);
}

.detail-list em {
  margin-left: auto;
  color: var(--fg-muted);
  font-style: normal;
}

.detail-list-note {
  color: var(--fg-muted);
  font-size: 12px;
  white-space: nowrap;
}

.detail-list .nomi-tag {
  margin-left: auto;
}

.detail-punch-time {
  min-width: 46px;
  font-family: var(--nomi-font-mono, monospace);
  font-size: 13px;
  font-weight: 600;
}

.detail-empty {
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
}

.attendance-empty {
  margin: 16px 0 0;
  color: var(--fg-muted);
  font-size: 13px;
  text-align: center;
}

/* --- 设置抽屉 ---------------------------------------------------------------
 * 与「导入用户」抽屉同一套三段式：标题栏一条下边线、内容区自己滚、底部一条上边线。
 * 内容比弹窗长得多（时间规则 + 判定规则 + 模板列表），所以底部按钮必须钉住，
 * 滚到模板列表中间时也能直接保存或取消，不用一路滑回底部。
 */
.nomi-attendance-settings :deep(.el-drawer__header) {
  margin-bottom: 0;
  padding: 16px 20px;
  border-bottom: 1px solid var(--nomi-border);
  color: var(--fg);
  font-weight: 600;
}

.nomi-attendance-settings :deep(.el-drawer__body) {
  padding: 18px 20px;
}

.nomi-attendance-settings :deep(.el-drawer__footer) {
  padding: 12px 20px;
  border-top: 1px solid var(--nomi-border);
}

.attendance-settings-section + .attendance-settings-section {
  margin-top: 24px;
  padding-top: 20px;
  border-top: 1px solid var(--nomi-border);
}

.settings-section-title {
  margin: 0 0 14px;
  font-size: 14px;
  font-weight: 600;
}

/* 分区标题行：左边标题（可带说明图标），右边挂这一块的次要操作。
   标题自带的 14px 下边距在这里交给行本身，免得按钮被顶到下一行。 */
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.section-head .settings-section-title {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 0;
}

/* 标题右侧的文字按钮：link 样式本身没有内边距，图标和文字靠 gap 撑开。
   文字包在 ElButton 自己的 span 里，gap 得下钻一层才生效。 */
.section-action {
  display: inline-flex;
  align-items: center;
  height: auto;
  padding: 0;
  font-size: 12.5px;
}

.section-action :deep(span) {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.time-rule-head,
.time-rule-row {
  display: grid;
  grid-template-columns: 80px 124px 32px minmax(0, 1fr) minmax(0, 1fr);
  align-items: center;
  column-gap: 12px;
  row-gap: 10px;
}

/* 真实占位元素，确保时间框与迟到框之间一定有空白。 */
.time-spacer {
  width: 32px;
}

/* 迟到、早退列加浅分隔线，与前面内容区分开。 */
.time-rule-head > :nth-child(4),
.time-rule-head > :nth-child(5),
.time-rule-row > :nth-child(4),
.time-rule-row > :nth-child(5) {
  padding-left: 8px;
  border-left: 1px solid var(--nomi-border);
}

.time-rule-head {
  margin-bottom: 8px;
  color: var(--fg-muted);
  font-size: 12px;
}

.time-rule-row + .time-rule-row {
  margin-top: 10px;
}

.time-hint {
  margin: 14px 0 0;
  padding-top: 10px;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
  border-top: 1px dashed var(--nomi-border);
}

.time-rule-label {
  font-size: 13px;
  white-space: nowrap;
}

/* 时间用下拉选择器，宽度跟普通下拉一样受列宽控制。 */
.time-picker {
  width: 100%;
}

.time-number {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.time-number :deep(.el-input-number) {
  width: 100%;
}

/* 宽屏有表头，行内标签不重复显示。 */
.time-number-label {
  display: none;
}

.time-unit {
  color: var(--fg-muted);
  font-size: 12px;
  white-space: nowrap;
}

.rule-item + .rule-item {
  margin-top: 12px;
}

/* 勾选框后面的说明图标。点击要断在图标上：它落在 el-checkbox 的 <label> 里，
   不加 .stop.prevent 的话点一下图标会顺手把勾选框点反。 */
.rule-tip {
  display: inline-flex;
  margin-left: 4px;
  vertical-align: middle;
}

/* 设置弹窗里「导出模板」这一块：提示文案顶格，和上传按钮同一行起步。 */
.template-hint {
  margin: 6px 0 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
}

.template-upload {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  margin-top: 10px;
}

.template-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}

.template-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--nomi-border);
  border-radius: 8px;
}

.template-name {
  flex: 1;
  overflow: hidden;
  font-size: 13px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.template-meta {
  color: var(--fg-muted);
  font-size: 12px;
  font-style: normal;
  white-space: nowrap;
}

.template-remove {
  flex: none;
}

.export-month-picker,
.export-template-select {
  width: 100%;
}

.export-scope {
  margin-top: 16px;
}

/* --- 人员顺序弹窗 -----------------------------------------------------------
 * 最上面是月份（多月导出时才出现），中间是四个一键排序，下面是名单。
 * 名单自己滚，弹窗高度不随人数涨。
 */
.order-month {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--nomi-border);
}

.order-month-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  color: var(--fg-muted);
  font-size: 12.5px;
}

.order-month-select {
  flex: 0 1 200px;
}

.order-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.order-option-flag {
  flex: none;
  color: var(--nomi-primary, #409eff);
  font-size: 11px;
  font-style: normal;
}

.order-sorters {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
}

.order-sort {
  display: flex;
  align-items: center;
  gap: 8px;
}

.order-sort-label {
  color: var(--fg-muted);
  font-size: 12.5px;
}

.order-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin: 12px 0 8px;
}

.order-hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.6;
}

.order-count {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  color: var(--fg-muted);
  font-size: 12px;
  white-space: nowrap;
}

.order-month-badge {
  padding: 0 6px;
  border: 1px solid var(--nomi-border);
  border-radius: 4px;
  font-style: normal;
  line-height: 18px;
}

/* 名单过长时自己滚：20 个人以上很常见，弹窗不能跟着一起长高。 */
.order-body {
  max-height: min(48vh, 420px);
  overflow-y: auto;
  border: 1px solid var(--nomi-border);
  border-radius: 8px;
}

.order-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.order-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  cursor: grab;
  transition: background-color 0.16s ease;
}

.order-item + .order-item {
  border-top: 1px solid var(--nomi-border);
}

.order-item:hover {
  background: color-mix(in srgb, var(--el-color-primary) 5%, transparent);
}

/* 拖起来的那行压暗；落点行上沿画一条主色线，明确「会插到这儿」。 */
.order-item.is-dragging {
  opacity: 0.45;
  cursor: grabbing;
}

.order-item.is-target {
  box-shadow: inset 0 2px 0 var(--el-color-primary);
}

.order-grip {
  display: inline-flex;
  color: var(--el-text-color-placeholder);
}

.order-no {
  min-width: 18px;
  color: var(--fg-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.order-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.order-position {
  flex: 0 0 auto;
  max-width: 30%;
  overflow: hidden;
  color: var(--fg-muted);
  font-size: 12px;
  font-style: normal;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.order-moves {
  display: flex;
  flex: 0 0 auto;
  gap: 2px;
}

/* 上/下移按钮：无边框图标按钮，禁用时只是变淡，不留一颗灰块。 */
.order-move {
  display: inline-flex;
  width: 22px;
  height: 22px;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--fg-muted);
  cursor: pointer;
  transition:
    color 0.16s ease,
    background-color 0.16s ease;
}

.order-move:hover:not(:disabled) {
  background: color-mix(in srgb, var(--el-color-primary) 10%, transparent);
  color: var(--el-color-primary);
}

.order-move:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.order-empty {
  margin: 0;
  padding: 18px 12px;
  color: var(--fg-muted);
  font-size: 12.5px;
  text-align: center;
}

.settings-upload :deep(.el-upload) {
  width: 100%;
}

.settings-upload :deep(.el-upload-dragger) {
  width: 100%;
  padding: 16px;
}

.upload-inner {
  display: flex;
  align-items: center;
  flex-direction: column;
  gap: 4px;
}

.upload-icon {
  color: var(--el-color-primary);
  line-height: 1;
}

.upload-text {
  margin: 0;
  font-size: 13px;
}

.upload-sub,
.import-hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
}

.import-line {
  margin: 12px 0 0;
  font-size: 13px;
}

.import-line--muted {
  color: var(--fg-muted);
  font-size: 12px;
}

/* 「文件与已有记录完全一致」是要人停下来核对文件的，不能用灰色弱化。 */
.import-line--warn {
  padding: 8px 10px;
  color: var(--el-color-warning);
  font-size: 12px;
  background: var(--el-color-warning-light-9);
  border-radius: var(--nomi-radius-sm);
}

.import-diff-list {
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
}

.import-diff-list li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  font-size: 12px;
}

.import-diff-list li + li {
  border-top: 1px solid var(--nomi-border);
}

.import-diff-list strong {
  min-width: 56px;
  font-weight: 600;
}

.import-diff-date {
  min-width: 44px;
  color: var(--fg-muted);
  font-family: var(--nomi-font-mono, monospace);
}

.import-diff-list code {
  padding: 1px 4px;
  font-family: var(--nomi-font-mono, monospace);
  background: var(--nomi-page-bg);
  border-radius: 3px;
}

.import-diff-list em {
  color: var(--fg-muted);
  font-style: normal;
}

/* 新值加粗，一眼看出改成了什么。 */
.import-diff-after {
  color: var(--el-color-primary);
  font-weight: 600;
}

.import-subtitle {
  margin: 14px 0 8px;
  font-size: 13px;
}

.import-unmatched {
  max-height: 180px;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
}

.import-unmatched li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 10px;
  font-size: 12px;
}

.import-unmatched li + li {
  border-top: 1px solid var(--nomi-border);
}

.import-unmatched strong {
  font-weight: 600;
}

.import-id {
  color: var(--fg-muted);
  font-family: var(--nomi-font-mono, monospace);
  letter-spacing: 0.4px;
}

.import-unmatched em {
  margin-left: auto;
  color: var(--fg-muted);
  font-style: normal;
}

/* 窄屏放不下两栏：退回单列。 */
@media (max-width: 720px) {
  .detail-body {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }
}

/* --- 批量修改 ------------------------------------------------------------ */

.batch-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}

.batch-scope {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
}

.batch-scope strong {
  color: var(--fg);
  font-size: 13px;
}

.batch-scope em {
  font-style: normal;
}

/* 「待保存 N 天」钉在右侧：改了几处是关窗前最想知道的那个数。 */
.batch-summary {
  margin-left: auto;
  padding: 2px 8px;
  color: var(--el-color-primary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  background: var(--el-color-primary-light-9, #f0f5ff);
  border-radius: 999px;
}

.batch-fill {
  padding: 10px 12px;
  margin-bottom: 12px;
  background: var(--nomi-page-bg);
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
}

.batch-fill-title {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 0 0 8px;
  font-size: 13px;
}

.batch-fill-fields {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) 104px 104px max-content;
  gap: 8px 10px;
  align-items: end;
}

.batch-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
  color: var(--fg-muted);
  font-size: 12px;
}

.batch-range-picker {
  width: 100%;
}

.batch-fill-number {
  width: 100%;
}

.batch-fill-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

/* 表头与行共用同一套列宽，数字框才对得齐。 */
.batch-list-head,
.batch-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 104px 104px 28px;
  gap: 8px;
  align-items: center;
}

.batch-list-head {
  padding: 0 8px 6px;
  color: var(--fg-muted);
  font-size: 12px;
}

.batch-list {
  max-height: 44vh;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
}

.batch-row {
  padding: 6px 8px;
  border-left: 3px solid transparent;
}

.batch-row + .batch-row {
  border-top: 1px solid var(--nomi-border);
}

/* 改过的行用主色描左边：三十来行里一眼看得出动了哪几天。 */
.batch-row.is-changed {
  background: var(--el-color-primary-light-9, #f0f5ff);
  border-left-color: var(--el-color-primary);
}

.batch-row.is-empty {
  background: var(--nomi-page-bg);
}

.batch-date {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.batch-date strong {
  min-width: 20px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.batch-weekday {
  color: var(--fg-muted);
  font-size: 12px;
  font-style: normal;
}

.batch-row.is-weekend .batch-date strong,
.batch-row.is-weekend .batch-weekday {
  color: var(--fg-muted);
}

.batch-date .nomi-tag {
  padding: 0 6px;
  font-size: 11px;
}

.batch-muted {
  color: var(--fg-muted);
  font-size: 11px;
  font-style: normal;
}

.batch-reset {
  display: inline-flex;
  width: 26px;
  height: 26px;
  align-items: center;
  justify-content: center;
  padding: 0;
  color: var(--fg-muted);
  background: transparent;
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
  cursor: pointer;
  transition:
    color 0.15s ease,
    border-color 0.15s ease;
}

.batch-reset:hover:not(:disabled) {
  color: var(--el-color-primary);
  border-color: var(--el-color-primary);
}

.batch-reset:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.batch-empty {
  padding: 24px 0;
  color: var(--fg-muted);
  font-size: 13px;
  text-align: center;
}

.batch-hint {
  margin: 10px 0 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.6;
}

/* 手机上弹窗是屏宽九成：批量填入退回两列，数字框不固定宽度，避免被压成一条线。 */
@media (max-width: 640px) {
  .batch-fill-fields {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  /* 日期区间和按钮各占整行，两个数字框并排。 */
  .batch-field--range,
  .batch-fill-actions {
    grid-column: 1 / -1;
  }

  .batch-fill-actions {
    justify-content: flex-end;
  }

  .batch-list-head {
    display: none;
  }

  /* 列宽按 320px 反推：日期列 88 + 两个 78 的数字框 + 26 的重置键 + 间距。 */
  .batch-list-head,
  .batch-row {
    grid-template-columns: minmax(74px, 1fr) 78px 78px 26px;
    gap: 4px;
  }

  .batch-row {
    padding: 6px 4px;
    border-left-width: 2px;
  }

  .batch-date {
    gap: 3px;
  }

  /* 窄屏日期列只有七十来像素，状态标签另起一行，不跟「03 周四」抢宽度。 */
  .batch-date .nomi-tag,
  .batch-muted {
    flex: 1 1 100%;
  }
}

/* 四个操作按钮在手机上按 2×2 排：一行放四个会把文字挤成两行。 */
@media (max-width: 480px) {
  .attendance-actions {
    flex-wrap: wrap;
  }

  .attendance-actions > .nomi-btn {
    flex: 1 1 calc(50% - 4px);
  }
}

/* 手机上的排序弹窗只有屏宽九成：月份标签单独一行，下拉铺满。 */
@media (max-width: 640px) {
  .order-month {
    flex-wrap: wrap;
    gap: 6px;
  }

  .order-month-select {
    flex: 1 1 100%;
  }
}

/* 手机上抽屉只有屏宽九成，600px 里排五列的排法会把两个数字框压成十几像素，
   输进去的数字直接看不见。这里退回「标签 + 控件」两列：时间一行，迟到、早退各一行。 */
@media (max-width: 640px) {
  .time-rule-head {
    display: none;
  }

  .time-rule-row {
    grid-template-columns: max-content minmax(0, 1fr);
    grid-template-areas:
      'label time'
      '. late'
      '. early';
    row-gap: 8px;
  }

  .time-rule-label {
    grid-area: label;
  }

  .time-picker {
    grid-area: time;
  }

  .time-spacer {
    display: none;
  }

  /* 竖排之后不再需要列分隔线，间距交给行距。 */
  .time-rule-row > :nth-child(4) {
    grid-area: late;
    padding-left: 0;
    border-left: 0;
  }

  .time-rule-row > :nth-child(5) {
    grid-area: early;
    padding-left: 0;
    border-left: 0;
  }

  .time-rule-row + .time-rule-row {
    margin-top: 0;
    padding-top: 10px;
    border-top: 1px dashed var(--nomi-border);
  }

  /* 英文标签（Afternoon start）比中文长，极窄屏允许「分钟」折到下一行，不至于顶出格子。 */
  .time-number {
    flex-wrap: wrap;
    row-gap: 4px;
  }

  .time-number-label {
    display: inline;
    flex: 0 0 auto;
    color: var(--fg-muted);
    font-size: 12px;
    font-style: normal;
  }

  /* 固定宽度而不是 100%：数字框留够位数，旁边的「分钟」也不会被挤走。
     120px 是按 320px 窄屏反推的：标签列 52 + 间距 12 + 24+6+120+6+24 = 244，还留有余量。 */
  .time-number :deep(.el-input-number) {
    flex: 0 0 auto;
    width: 120px;
  }
}

@media (max-width: 900px) {
  .attendance-day {
    min-height: 76px;
    padding: 6px;
  }
}

/* 工具条拆成两行：项目 / 人员一行，导入 / 导出 / 设置一行。
   两组各占满一行，行内元素均分宽度，避免按钮被挤成两行或下拉只剩几十像素。
   断点跟 800px 的移动端一致：再窄下去五个控件一行放不下，会拆得乱七八糟。 */
@media (max-width: 800px) {
  .attendance-toolbar {
    gap: 10px;
  }

  .attendance-filters,
  .attendance-actions {
    flex: 1 1 100%;
    flex-wrap: nowrap;
    gap: 8px;
  }

  .attendance-filter {
    flex: 1 1 0;
    min-width: 0;
    gap: 6px;
  }

  .attendance-project-select,
  .attendance-person-select {
    flex: 1 1 0;
    width: auto;
    min-width: 0;
  }

  .attendance-actions > .nomi-btn {
    flex: 1 1 0;
    padding: 0 8px;
    justify-content: center;
  }
}

@media (max-width: 640px) {
  /* 月份切换条：手机上标题单独一行，导航占满整行，月份居中、「今天」靠右。 */
  .attendance-panel-head {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
  }

  .attendance-month-nav {
    gap: 6px;
  }

  .attendance-month-nav strong {
    flex: 1 1 0;
    min-width: 0;
  }

  /* 工时汇总在标签后面挤不下，单独占一行。 */
  .attendance-hours-total {
    flex: 1 1 100%;
    margin-left: 0;
  }

  .attendance-weekdays,
  .attendance-grid {
    gap: 3px;
  }

  /* 一格只剩三十来像素可用：居中排版比左对齐更好读，打卡时间那行直接收起
     （点格子进详情看完整时间），留下日期、状态、工时三样。 */
  .attendance-day {
    align-items: center;
    gap: 4px;
    padding: 5px 3px;
    text-align: center;
  }

  .attendance-day-num {
    font-size: 11px;
  }

  .attendance-day .nomi-tag {
    align-self: center;
    padding: 1px 3px;
    font-size: 10px;
  }

  .attendance-day-time {
    display: none;
  }

  /* 正常工时和加班各占一行，四十像素宽塞不下「8.0h +1.5h」。 */
  .attendance-day-hours {
    flex-wrap: wrap;
    justify-content: center;
    gap: 2px;
    font-size: 10px;
  }

  .attendance-day-rest {
    font-size: 10px;
  }
}

/* --- 离职扣除 ------------------------------------------------------------- */

/* 工时与扣除贴底：没扣过的格子显示工时，扣过的格子两行都靠下，行高不会跳。 */
.attendance-day-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: auto;
}

.attendance-day-deduct {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.2;
}

.attendance-day-deduct em {
  font-style: normal;
}

/* 扣金额 = 红，扣差价 = 紫：和「加班（橙）」「缺卡（红底标签）」都不撞。 */
.attendance-day-deduct .is-amount {
  color: var(--el-color-danger);
}

.attendance-day-deduct .is-difference {
  color: #8b5cf6;
}

/* 整格描边：只有一种扣除时用它自己的颜色，两种都有时留给下面两个色块说明。 */
.attendance-day.is-deduct-amount {
  border-color: rgb(220 38 38 / 45%);
}

.attendance-day.is-deduct-difference {
  border-color: rgb(139 92 246 / 45%);
}

.attendance-day.is-deduct-amount.is-deduct-difference {
  border-color: rgb(139 92 246 / 45%);
}

.nomi-tag--deduct-amount {
  color: var(--el-color-danger);
  background: rgb(220 38 38 / 12%);
}

.nomi-tag--deduct-difference {
  color: #8b5cf6;
  background: rgb(139 92 246 / 12%);
}

.attendance-hours-deduct {
  color: var(--el-color-danger);
}

.detail-deduct-value {
  color: var(--el-color-danger);
  font-style: normal;
  font-weight: 600;
}

/* 扣除弹窗：字段一行一个，预览单独一块底色，保存前先把要扣几天看明白。 */
.deduct-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.deduct-person {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 8px 10px;
  background: var(--nomi-page-bg);
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
  color: var(--fg-muted);
  font-size: 13px;
}

.deduct-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
}

.deduct-date,
.deduct-amount {
  width: 200px;
}

.deduct-wages {
  display: flex;
  gap: 18px;
  color: var(--fg-muted);
  font-size: 12px;
}

.deduct-wages strong {
  margin-left: 6px;
  color: var(--fg);
  font-variant-numeric: tabular-nums;
}

.deduct-days {
  color: var(--fg-muted);
  font-style: normal;
}

.deduct-hint,
.deduct-empty {
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.6;
}

.deduct-warn {
  margin: 0;
  color: var(--el-color-danger);
  font-size: 12px;
  line-height: 1.6;
}

.deduct-preview {
  padding: 10px 12px;
  background: var(--nomi-page-bg);
  border: 1px solid var(--nomi-border);
  border-radius: var(--nomi-radius-sm);
}

.deduct-preview-title {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
}

.deduct-preview-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.deduct-preview-list li {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.deduct-preview-list span {
  color: var(--fg-muted);
}

.deduct-preview-list em {
  font-style: normal;
  font-variant-numeric: tabular-nums;
}

.deduct-preview-range em {
  font-family: var(--nomi-font-mono, monospace);
}

@media (max-width: 640px) {
  .deduct-field {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }

  .deduct-date,
  .deduct-amount {
    width: 100%;
  }
}
</style>
