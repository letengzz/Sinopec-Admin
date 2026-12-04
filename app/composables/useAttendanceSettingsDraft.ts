/**
 * 考勤设置的「草稿 + 月份」状态：考勤页和工资页的设置抽屉共用这一套。
 *
 * 两页本来就编辑同一份偏好（同一个本地存储键），抽屉的行为必须一致：打开时停在
 * 正在看的那个月、改完点保存才落盘、跟默认一模一样的月份不单独存。各写一份迟早
 * 会出现「考勤页改了 9 月、工资页改了默认」这种两边都不明白的状态。
 *
 * 月份的语义：
 *   `''`  —— 默认时间，所有没有单独设置的月份都用它；
 *   `YYYY-MM` —— 该月单独一份，判定时由 `settingsForMonth` 取当月那份。
 */
import { computed, ref, type ComputedRef, type Ref, type WritableComputedRef } from 'vue';
import { useStorage } from '@vueuse/core';
import {
  ATTENDANCE_SETTINGS_KEY,
  cloneRules,
  cloneSettings,
  createDefaultSettings,
  hasMonthRules,
  monthKeyList,
  normalizeSettings,
  pruneMonthRules,
  type AttendanceSettings,
  type TimeRule,
} from '../utils/attendance-settings';

export interface AttendanceSettingsDraft {
  /** 已归一化的生效设置（页面算工时用这份） */
  settings: ComputedRef<AttendanceSettings>;
  visible: Ref<boolean>;
  draft: Ref<AttendanceSettings>;
  /** 正在编辑哪个月：'' = 默认 */
  month: Ref<string>;
  /** ElDatePicker（type=month）的双向绑定：清空 = 回到默认 */
  monthDate: WritableComputedRef<Date | null>;
  /** 抽屉里 v-for 的那 4 条规则 */
  rules: ComputedRef<TimeRule[]>;
  monthLabel: ComputedRef<string>;
  monthOverridden: ComputedRef<boolean>;
  monthHint: ComputedRef<string>;
  overriddenMonths: ComputedRef<string[]>;
  /** 打开抽屉，默认停在 initialMonth（传当前正在看的月份） */
  open(initialMonth?: string): void;
  /** 落盘（剪掉与默认一致的月份）并关闭 */
  save(): void;
  /** 整份恢复出厂：时间规则、判定开关、按月设置全清 */
  resetAll(): void;
  /** 当前月回到默认时间 */
  resetMonth(): void;
}

function monthLabelOf(key: string, locale: string): string {
  const [yearText = '1970', monthText = '1'] = key.split('-');
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric',
    month: 'long',
  }).format(new Date(Number(yearText), Number(monthText) - 1, 1));
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function useAttendanceSettingsDraft(): AttendanceSettingsDraft {
  const { t, locale } = useI18n();
  const stored = useStorage<AttendanceSettings>(
    ATTENDANCE_SETTINGS_KEY,
    createDefaultSettings(),
  );
  const settings = computed(() => normalizeSettings(stored.value));

  const visible = ref(false);
  const draft = ref<AttendanceSettings>(normalizeSettings(stored.value));
  const month = ref('');

  // v-model 要能接住「就地改 rule.time」的写操作，所以必须返回草稿里的真实数组。
  const rules = computed<TimeRule[]>(() =>
    month.value ? (draft.value.monthRules[month.value] ?? draft.value.rules) : draft.value.rules,
  );

  const monthDate = computed<Date | null>({
    get() {
      if (!month.value) return null;
      const [yearText = '1970', monthText = '1'] = month.value.split('-');
      return new Date(Number(yearText), Number(monthText) - 1, 1);
    },
    set(value) {
      selectMonth(value ? `${value.getFullYear()}-${pad(value.getMonth() + 1)}` : '');
    },
  });

  const monthLabel = computed(() =>
    month.value ? monthLabelOf(month.value, locale.value) : t('layout.attendance.settings.monthDefault'),
  );
  const monthOverridden = computed(
    () => Boolean(month.value) && hasMonthRules(draft.value, month.value),
  );
  const monthHint = computed(() => {
    if (!month.value) return t('layout.attendance.settings.monthHintDefault');
    return t(
      monthOverridden.value
        ? 'layout.attendance.settings.monthHintOverride'
        : 'layout.attendance.settings.monthHintMonth',
      { month: monthLabel.value },
    );
  });
  const overriddenMonths = computed(() =>
    monthKeyList(draft.value).map((key) => monthLabelOf(key, locale.value)),
  );

  /**
   * 切到某个月：没有单独设置就先复制默认值当草稿。
   *
   * 复制出来、最后又和默认一模一样的月份会在保存时被 `pruneMonthRules` 剪掉，
   * 所以「点开看了一眼」不会在偏好里留下一条看不出差别的记录。
   */
  function selectMonth(next: string): void {
    if (next && !draft.value.monthRules[next]) {
      draft.value.monthRules = {
        ...draft.value.monthRules,
        [next]: cloneRules(draft.value.rules),
      };
    }
    month.value = next;
  }

  function open(initialMonth = ''): void {
    draft.value = normalizeSettings(stored.value);
    // 先清空再选：`selectMonth` 需要拿到干净的草稿，否则上一个月份的编辑会带进来。
    month.value = '';
    if (initialMonth) selectMonth(initialMonth);
    visible.value = true;
  }

  function save(): void {
    stored.value = cloneSettings(pruneMonthRules(draft.value));
    visible.value = false;
  }

  function resetAll(): void {
    draft.value = createDefaultSettings();
    month.value = '';
  }

  function resetMonth(): void {
    if (!month.value) return;
    draft.value.monthRules = {
      ...draft.value.monthRules,
      [month.value]: cloneRules(draft.value.rules),
    };
  }

  return {
    settings,
    visible,
    draft,
    month,
    monthDate,
    rules,
    monthLabel,
    monthOverridden,
    monthHint,
    overriddenMonths,
    open,
    save,
    resetAll,
    resetMonth,
  };
}
