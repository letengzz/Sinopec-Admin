<script setup lang="ts">
/**
 * 工资管理：一行一个账号、一个月一张表。
 *
 * 金额来自用户管理里的「考勤工资 / 实际工资」，工时来自考勤打卡记录：
 * 选定月份后，服务端按考勤页同一份判定规则算出当月工时，再折成工日 ——
 * 考勤工时（天）= 小时 ÷ 当月（上午段 + 下午段）；
 * 考勤最终工资 = 考勤工时（天）× 考勤日工资。
 *
 * 版式与系统日志的列表保持一致：工具条（筛选 + 查询/重置）→ 表体 → 分页，
 * 右侧固定「导出工资表 / 设置」。滚轮留在表体里，翻页时工具条和分页不跟着动。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { useStorage } from '@vueuse/core';
import {
  ElButton,
  ElCheckbox,
  ElCheckboxGroup,
  ElDatePicker,
  ElDialog,
  ElDrawer,
  ElInput,
  ElInputNumber,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElPopover,
  ElSelect,
  ElSwitch,
  ElTable,
  ElTableColumn,
  ElTag,
  ElUpload,
  type UploadFile,
} from 'element-plus';
import NomiIcon from '../../../components/layout/NomiIcon.vue';
import { useFillTable } from '../../../composables/useFillTable';
import { useMobileLayout } from '../../../composables/useMobileLayout';
import {
  deleteSalaryTemplate,
  exportSalaries,
  fetchSalaryDiffs,
  fetchSalaryPayouts,
  fetchSalaryProjects,
  fetchSalaryTemplateMapping,
  fetchSalaryTemplates,
  fetchSalaryWages,
  fetchSalaries,
  saveSalaryTemplateMapping,
  saveSalaryWages,
  setSalaryPayout,
  uploadSalaryTemplate,
  type SalaryTemplateField,
  type SalaryTemplateItem,
  type SalaryTemplateMappingValue,
} from '../../../services/salary';
import type { DepartmentItem } from '../../../types/permission';
import type {
  SalaryDiffItem,
  SalaryDiffResult,
  SalaryItem,
  SalaryPayoutMonth,
  SalaryState,
  SalaryWageItem,
  WageField,
} from '../../../types/salary';
import { saveBase64File } from '../../../utils/download';
import {
  DEFAULT_PAGE_SIZE,
  DEFAULT_SALARY_SUMMARY_FIELDS,
  MAX_PAGE_SIZE,
  NO_PAGINATION,
  normalizePageSize,
  normalizeSummaryFields,
  SALARY_SUMMARY_FIELDS,
  type SalarySummaryField,
} from '../../../utils/salary-summary';

definePageMeta({ layout: 'admin', keepalive: true, pageFill: true });
defineOptions({ name: 'NomiAdminSalary' });

const { t, locale } = useI18n();
const { wrapRef: tableWrap, tableHeight } = useFillTable();
const { isMobile } = useMobileLayout();
useHead({ title: computed(() => t('layout.menu.salary')) });

/**
 * 判定规则和考勤页共用同一个存储键：两页各存一份，
 * 「日历上 8 小时、工资表按 7.5 小时发」这种事迟早会发生。
 *
 * 这里只读不写：时间规则与判定开关都在考勤页的「设置」里维护，
 * 工资页的设置只留导出模板，避免同一个开关有两处入口、改完不知道哪份生效。
 */
const { settings: activeSettings } = useAttendanceSettingsDraft();

// --- 设置（导出模板）----------------------------------------------------------

const settingsVisible = ref(false);

const templates = ref<SalaryTemplateItem[]>([]);
const templateLoading = ref(false);
const templateUploading = ref(false);
/**
 * 导出使用哪个模板：按项目各记一份，跟着页面上的项目筛选走。
 *
 * 键是项目 id（0 = 「全部项目」视图）。不同项目的工资表版式不一样，
 * 共用一个 id 迟早会出现「切到 B 项目还用着 A 项目的模板」。
 */
const templateSelection = useStorage<Record<string, number>>('nomi-salary-template-by-project', {});
const templateKey = computed(() => String(state.departmentId));
const selectedTemplateId = computed<number>({
  get: () => templateSelection.value[templateKey.value] ?? 0,
  set: (value) => {
    templateSelection.value = { ...templateSelection.value, [templateKey.value]: value };
  },
});
const draftTemplateId = ref(0);

/**
 * 「导出使用」里能选的模板：
 *   · 筛选了项目 → 本项目的模板 + 通用模板；
 *   · 全部项目 → 只留通用模板 —— 一张项目的版式套到所有项目上，签名栏和列口径都不对。
 */
const selectableTemplates = computed(() =>
  state.departmentId > 0 ? templates.value : templates.value.filter((item) => item.departmentId === 0),
);

// 升级前只存了一个全局选择：先把它当成「全部项目」视图的选择，别让人突然回到系统格式。
const legacyTemplateId = useStorage<number>('nomi-salary-template', 0);
if (legacyTemplateId.value > 0 && !templateSelection.value['0']) {
  templateSelection.value = { ...templateSelection.value, '0': legacyTemplateId.value };
}

// --- 导出规则（每页条数 / 每页小计）-------------------------------------------
//
// 列表固定不分页，一次显示全部；这两条只作用于导出：按多少条分一段，
// 段后加小计行还是打印分页符。和导出模板一样存在本地，不同岗位习惯不同。

/**
 * 导出时每页条数：手工输入，只有设置里这一个入口。
 * 填 -1 表示导出不分段 —— 一整张连续的表。
 */
const pageSize = useStorage<number>('nomi-salary-page-size', DEFAULT_PAGE_SIZE);
const summaryEnabled = useStorage<boolean>('nomi-salary-summary-enabled', false);
const summaryFields = useStorage<SalarySummaryField[]>('nomi-salary-summary-fields', [
  ...DEFAULT_SALARY_SUMMARY_FIELDS,
]);

/** 小计字段的显示名复用表头文案：改表头时不会出现两套叫法。 */
const SUMMARY_FIELD_LABELS: Record<SalarySummaryField, string> = {
  attendanceSalary: 'layout.salary.table.attendanceSalary',
  actualSalary: 'layout.salary.table.actualSalary',
  deductionSalary: 'layout.salary.table.deductionSalary',
  monthDays: 'layout.salary.table.monthHours',
  finalSalary: 'layout.salary.table.finalSalary',
  actualFinalSalary: 'layout.salary.table.actualFinalSalary',
  diff: 'layout.salary.table.diff',
};

const draftPageSize = ref(DEFAULT_PAGE_SIZE);
const draftSummaryEnabled = ref(false);
const draftSummaryFields = ref<SalarySummaryField[]>([]);

const summaryFieldOptions = computed(() =>
  SALARY_SUMMARY_FIELDS.map((field) => ({ field, label: t(SUMMARY_FIELD_LABELS[field]) })),
);

const pickedSummaryText = computed(() =>
  summaryFieldOptions.value
    .filter((item) => draftSummaryFields.value.includes(item.field))
    .map((item) => item.label)
    .join('、'),
);

/** 本地值可能被手改过：读出来先归一（负数 → 不分页，0/超大值夹到边界）。 */
const activePageSize = computed(() => normalizePageSize(pageSize.value));
const activeSummaryFields = computed(() => normalizeSummaryFields(summaryFields.value));

async function loadTemplates(): Promise<void> {
  templateLoading.value = true;
  try {
    // 按当前筛选的项目取：接口只回「本项目的 + 通用模板」；全部项目时回全部。
    const result = await fetchSalaryTemplates(state.departmentId);
    templates.value = result.list;
    // 之前选的模板被删了、换了项目、或「全部项目」下选了项目模板：静默回落到默认格式。
    if (
      draftTemplateId.value !== 0 &&
      !selectableTemplates.value.some((item) => item.id === draftTemplateId.value)
    ) {
      draftTemplateId.value = 0;
    }
    if (
      selectedTemplateId.value !== 0 &&
      !selectableTemplates.value.some((item) => item.id === selectedTemplateId.value)
    ) {
      selectedTemplateId.value = 0;
    }
  } catch {
    // 模板列表拉不到不该挡住设置面板：至少时间规则还能改。
    templates.value = [];
  } finally {
    templateLoading.value = false;
  }
}

function openSettings(): void {
  draftTemplateId.value = selectedTemplateId.value;
  draftPageSize.value = activePageSize.value;
  draftSummaryEnabled.value = summaryEnabled.value === true;
  draftSummaryFields.value = [...activeSummaryFields.value];
  settingsVisible.value = true;
  void loadTemplates();
}

function saveSettings(): void {
  const size = normalizePageSize(draftPageSize.value);

  selectedTemplateId.value = draftTemplateId.value;
  pageSize.value = size;
  summaryEnabled.value = draftSummaryEnabled.value;
  summaryFields.value = [...draftSummaryFields.value];

  settingsVisible.value = false;
  ElMessage.success(t('layout.salary.settings.saved'));
}

function formatSize(size: number): string {
  if (size <= 0) return '—';
  return size >= 1024 * 1024
    ? `${(size / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(size / 1024))} KB`;
}

async function runTemplateUpload(file: File): Promise<void> {
  if (!/\.xlsx$/i.test(file.name)) {
    ElMessage.error(t('layout.salary.settings.formats'));
    return;
  }
  // 模板按项目区分：「全部项目」视图下不知道该归给谁，先让人筛一个项目。
  if (state.departmentId <= 0) {
    ElMessage.warning(t('layout.salary.settings.uploadNeedProject'));
    return;
  }
  templateUploading.value = true;
  try {
    const created = await uploadSalaryTemplate(file, state.departmentId);
    templates.value = [created, ...templates.value];
    // 刚传的模板八成就是这次要用的：直接选中，省一次点击。
    draftTemplateId.value = created.id;
    ElMessage.success(t('layout.salary.settings.uploaded', { name: created.name }));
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

async function removeTemplate(item: SalaryTemplateItem): Promise<void> {
  try {
    await ElMessageBox.confirm(
      t('auth.common.confirmDelete'),
      t('layout.salary.settings.deleteTitle', { name: item.name }),
      { type: 'warning' },
    );
  } catch {
    return;
  }
  try {
    await deleteSalaryTemplate(item.id);
    templates.value = templates.value.filter((template) => template.id !== item.id);
    if (draftTemplateId.value === item.id) draftTemplateId.value = 0;
    if (selectedTemplateId.value === item.id) selectedTemplateId.value = 0;
    ElMessage.success(t('layout.salary.settings.deleted'));
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

// --- 模板列对应关系（左侧表头文字 → 右侧系统字段）----------------------------
//
// 模板是单位自己的版式，列名五花八门（「身份证号码」「开户银行」「出勤天数」），
// 靠关键字猜总有猜错的时候。所以给人一个显式配置的地方：左边把表头文字原样列出来，
// 右边选这一列该填什么，导出时严格按这个配置填。

/** 下拉里的字段顺序：自增编号 → 身份信息 → 职位与工时工资，和纸质工资表的列序一致。 */
const MAPPING_FIELD_ORDER: readonly SalaryTemplateField[] = [
  'serialNumber',
  'idCard',
  'name',
  'mobile',
  'bankName',
  'bankAccount',
  'bankCode',
  'position',
  'monthDays',
  'attendanceSalary',
  'deductionSalary',
  'finalSalary',
];

/** 字段名复用现有文案：用户管理里怎么叫，这里就怎么叫。 */
const MAPPING_FIELD_LABELS: Record<SalaryTemplateField, string> = {
  serialNumber: 'layout.salary.settings.mappingSerial',
  idCard: 'auth.user.idCard',
  name: 'layout.salary.table.name',
  mobile: 'auth.user.mobile',
  bankName: 'auth.user.bankName',
  bankAccount: 'auth.user.bankAccount',
  bankCode: 'auth.user.bankCode',
  position: 'auth.user.position',
  monthDays: 'layout.salary.settings.mappingDays',
  attendanceSalary: 'layout.salary.table.attendanceSalary',
  // 下拉里只写「扣除工资」：带上「（元/月）」会被当成公式里的字段名，服务端认不出来。
  deductionSalary: 'layout.salary.settings.mappingDeduction',
  finalSalary: 'layout.salary.table.finalSalary',
};

const mappingFieldOptions = computed(() =>
  MAPPING_FIELD_ORDER.map((value) => ({ value, label: t(MAPPING_FIELD_LABELS[value]) })),
);

interface MappingRow {
  column: number;
  label: string;
  /** 空串 = 不填写（这一列导出时保持原样） */
  field: SalaryTemplateField | '';
  /**
   * 右侧输入框的内容，两种写法：
   *   · `=` 开头 = Excel 公式，`{I}` 表示本行的 I 列，导出时按行号展开成 `I30`、`I40`；
   *   · 不以 `=` 开头 = 固定文本，每行都填这段字；`{你好{5}}` 只填 5 行。
   * 与 field 互斥：填了这里就不再选字段。
   */
  formula: string;
}

const mappingVisible = ref(false);
const mappingLoading = ref(false);
const mappingSaving = ref(false);
const mappingTarget = ref<SalaryTemplateItem | null>(null);
const mappingHeaderRow = ref(0);
const mappingRows = ref<MappingRow[]>([]);

/** 写法速查弹窗：示例里的花括号是普通文本，不用 i18n 插值，也就不必转义。 */
const formulaHelpVisible = ref(false);

interface FormulaHelpRow {
  key: string;
  /** 这一列怎么写 */
  syntax: string;
  /** 写出来是什么效果 */
  meaning: string;
  /** 导出到 Excel 里长什么样 */
  effect: string;
  /** effect 是代码（等宽字体展示） */
  code?: boolean;
}

/**
 * 写法速查的内容：写法直接用字符串写字面量（花括号不经过 vue-i18n），
 * 说明与效果走文案，换语言时表格跟着变。
 */
const formulaHelpRows = computed<FormulaHelpRow[]>(() => {
  const t2 = (key: string): string => t(`layout.salary.settings.${key}`);
  return [
    {
      key: 'field',
      syntax: t2('formulaHelpFieldSyntax'),
      meaning: t2('formulaHelpFieldMeaning'),
      effect: t2('formulaHelpFieldEffect'),
    },
    {
      key: 'formula',
      syntax: '=ROUND({D}*{E},0)',
      meaning: t2('formulaHelpFormulaMeaning'),
      effect: '=ROUND(D2*E2,0)',
      code: true,
    },
    {
      key: 'if',
      syntax: '={if(扣除工资>0){-{扣除工资}}}',
      meaning: t2('formulaHelpIfMeaning'),
      // if 在导出时判好，Excel 里只剩成立的那一边（配了扣除工资列就是 -F2）。
      effect: '=-F2',
      code: true,
    },
    {
      key: 'text',
      syntax: t2('formulaHelpTextSyntax'),
      meaning: t2('formulaHelpTextMeaning'),
      effect: t2('formulaHelpTextEffect'),
    },
    {
      key: 'limit',
      syntax: '{你好{5}}',
      meaning: t2('formulaHelpLimitMeaning'),
      effect: t2('formulaHelpLimitEffect'),
    },
    {
      key: 'fieldText',
      syntax: '{姓名}的考勤',
      meaning: t2('formulaHelpFieldTextMeaning'),
      effect: t2('formulaHelpFieldTextEffect'),
    },
    {
      key: 'blank',
      syntax: t2('formulaHelpBlankSyntax'),
      meaning: t2('formulaHelpBlankMeaning'),
      effect: t2('formulaHelpBlankEffect'),
    },
  ];
});

/** 列号转 Excel 列名：1 → A，27 → AA。 */
function columnLetter(column: number): string {
  let value = column;
  let text = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    text = String.fromCharCode(65 + remainder) + text;
    value = Math.floor((value - 1) / 26);
  }
  return text;
}

async function openMapping(item: SalaryTemplateItem): Promise<void> {
  mappingTarget.value = item;
  mappingRows.value = [];
  mappingHeaderRow.value = 0;
  mappingVisible.value = true;
  mappingLoading.value = true;
  try {
    const result = await fetchSalaryTemplateMapping(item.id);
    mappingHeaderRow.value = result.headerRow;
    mappingRows.value = result.columns.map((column) => ({
      column: column.column,
      label: column.label,
      field: column.field ?? '',
      // 库里存的公式不带等号，摆到输入框里要还原成 `=...`，不然会被当成文本。
      formula: column.formula
        ? `=${column.formula.replace(/^=/u, '')}`
        : (column.text ?? ''),
    }));
  } catch (error) {
    // 读不到表头就没法配（多半是模板结构特殊）：说清楚并关掉，不留一个空弹窗。
    ElMessage.error((error as Error).message);
    mappingVisible.value = false;
    mappingTarget.value = null;
  } finally {
    mappingLoading.value = false;
  }
}

async function saveMapping(): Promise<void> {
  const target = mappingTarget.value;
  if (!target || mappingSaving.value) return;

  const columns: Record<number, SalaryTemplateMappingValue> = {};
  for (const row of mappingRows.value) {
    const formula = row.formula.trim();
    // 一列只能填一种，输入框里有内容就忽略下拉。
    // 以 `=` 开头是 Excel 公式，其余按固定文本写进格子。
    if (formula.startsWith('=')) columns[row.column] = { formula };
    else if (formula) columns[row.column] = { text: formula };
    else if (row.field) columns[row.column] = row.field;
  }
  if (Object.keys(columns).length === 0) {
    ElMessage.error(t('layout.salary.settings.mappingRequired'));
    return;
  }

  mappingSaving.value = true;
  try {
    await saveSalaryTemplateMapping(target.id, mappingHeaderRow.value, columns);
    target.mapped = true;
    mappingVisible.value = false;
    ElMessage.success(t('layout.salary.settings.mappingSaved'));
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    mappingSaving.value = false;
  }
}

const state = reactive({
  list: [] as SalaryItem[],
  total: 0,
  /** 当前筛选范围内有人填了实际工资 —— 决定「实际工资」列出不出来 */
  actualSalaryInUse: false,
  /** 有人填了扣除工资 —— 决定「扣除工资」列出不出来 */
  deductionSalaryInUse: false,
  loading: false,
  keyword: '',
  departmentId: 0,
  salaryState: '' as SalaryState,
});

/** 月份选择：ElDatePicker 的 months 类型给 Date，接口要 YYYY-MM。 */
const monthDate = ref(new Date());
const monthKey = computed(
  () => `${monthDate.value.getFullYear()}-${String(monthDate.value.getMonth() + 1).padStart(2, '0')}`,
);

const departments = ref<DepartmentItem[]>([]);
const projectLoading = ref(false);
const exporting = ref(false);

/** 项目下拉只列顶层项目：工资是按项目看的，子部门列出来只会让人纠结选哪个。 */
const topProjects = computed(() => departments.value.filter((item) => !item.pid || item.pid === 0));

/** 未定薪显示破折号：写 ¥0.00 会让人以为「这个人的工资是 0」。 */
function salaryText(value: number | null): string {
  if (value === null || value === undefined) return '—';
  return `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 工时按天显示，两位小数：半个工日就是 0.5，别显示成一长串。 */
function daysText(value: number): string {
  return value.toFixed(2);
}

/** 表格插槽给的是 DefaultRow，这里收窄一次：调用方不必在模板里到处写 as。 */
function settled(raw: unknown): boolean {
  const item = raw as SalaryItem;
  return item.attendanceSalary !== null || item.actualSalary !== null;
}

function rowIndex(index: number): number {
  return index + 1;
}

/**
 * 「实际工资」列按需出现：一个人都没填过就不占地方（常年空白的一列只是噪音），
 * 有人设了值才插到「考勤工资」右边 —— 两笔钱挨着放，谁走哪套口径一眼能对上。
 *
 * 判断用的是服务端按**当前筛选的全量结果**算出来的标记，不是这一页的 20 行：
 * 最后一页刚好没人填，列就忽然不见了，比一直挂着更让人以为数丢了。
 */
const hasActualSalary = computed(() => state.actualSalaryInUse);

/** 扣除工资列同样按需出现：与「实际工资」同一个判据，全表没人扣就不占地方。 */
const hasDeductionSalary = computed(() => state.deductionSalaryInUse);

/**
 * 离职人员整行标红：这些人不应该再参与当月发薪，
 * 灰白表格里混着一个已经离职的人比数字算错更难发现。
 */
function salaryRowClass({ row }: { row: SalaryItem }): string {
  return row.resignDate ? 'is-resigned' : '';
}

// --- 工资设置弹窗（考勤工资 / 实际工资）----------------------------------------

const wageVisible = ref(false);
const wageField = ref<WageField>('attendance');
const wageLoading = ref(false);
const wageSaving = ref(false);
const wageRows = ref<SalaryWageItem[]>([]);
/** 草稿：id → 金额（null = 清空）。保存时只提交和原值不同的行。 */
const wageDrafts = ref(new Map<number, number | null>());
const wageKeyword = ref('');
const batchPosition = ref('');
const batchAmount = ref<number | null>(null);

const wageTitle = computed(() =>
  t(
    wageField.value === 'attendance'
      ? 'layout.salary.wage.attendanceTitle'
      : wageField.value === 'actual'
        ? 'layout.salary.wage.actualTitle'
        : 'layout.salary.wage.deductionTitle',
  ),
);

/** 扣除工资是元/月固定，另外两项是元/日 —— 弹窗里的单位与提示要跟着切。 */
const isDeductionWage = computed(() => wageField.value === 'deduction');

function originalWage(row: SalaryWageItem): number | null {
  if (wageField.value === 'attendance') return row.attendanceSalary;
  if (wageField.value === 'actual') return row.actualSalary;
  return row.deductionSalary;
}

/** 岗位下拉：按本地化排序，空职位的账号不参与批量（没法用空串当选项）。 */
const positionOptions = computed(() =>
  [...new Set(wageRows.value.map((row) => row.position).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, locale.value === 'en' ? 'en' : 'zh-Hans-CN'),
  ),
);

const filteredWageRows = computed(() => {
  const keyword = wageKeyword.value.trim().toLowerCase();
  if (!keyword) return wageRows.value;
  return wageRows.value.filter((row) =>
    [row.nickname, row.position, row.departmentName].some((value) =>
      value.toLowerCase().includes(keyword),
    ),
  );
});

/** 改了还没保存的行数：标题栏/按钮上直接显示，避免以为改完就生效了。 */
const wageChangedCount = computed(
  () =>
    wageRows.value.filter((row) => {
      const draft = wageDrafts.value.get(row.id);
      return draft !== undefined && draft !== originalWage(row);
    }).length,
);

function openWageDialog(field: WageField): void {
  wageField.value = field;
  wageKeyword.value = '';
  batchPosition.value = '';
  batchAmount.value = null;
  wageDrafts.value = new Map();
  wageVisible.value = true;
  void loadWages();
}

async function loadWages(): Promise<void> {
  wageLoading.value = true;
  try {
    // 名单跟着页面上的项目筛选走：在某个项目里设置工资，不该顺手改到别的项目。
    const result = await fetchSalaryWages({ departmentId: state.departmentId });
    wageRows.value = result.list;
    const drafts = new Map<number, number | null>();
    for (const row of result.list) drafts.set(row.id, originalWage(row));
    wageDrafts.value = drafts;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    wageLoading.value = false;
  }
}

function setWageDraft(id: number, value: number | null | undefined): void {
  // ElInputNumber 清空时给 null；undefined 视同清空，不留在草稿里。
  wageDrafts.value.set(id, value ?? null);
}

/** 按岗位批量填入：只改草稿，保存前还能逐人微调。 */
function fillByPosition(): void {
  if (!batchPosition.value || batchAmount.value === null) {
    ElMessage.warning(t('layout.salary.wage.batchRequired'));
    return;
  }
  let count = 0;
  for (const row of wageRows.value) {
    if (row.position !== batchPosition.value) continue;
    wageDrafts.value.set(row.id, batchAmount.value);
    count += 1;
  }
  ElMessage.success(t('layout.salary.wage.filled', { count }));
}

async function saveWages(): Promise<void> {
  const items = wageRows.value
    .filter((row) => {
      const draft = wageDrafts.value.get(row.id);
      return draft !== undefined && draft !== originalWage(row);
    })
    .map((row) => ({ userId: row.id, amount: wageDrafts.value.get(row.id) ?? null }));

  if (items.length === 0) {
    ElMessage.info(t('layout.salary.wage.noChange'));
    return;
  }

  wageSaving.value = true;
  try {
    const result = await saveSalaryWages(wageField.value, items);
    wageVisible.value = false;
    ElMessage.success(t('layout.salary.wage.saved', { count: result.updated }));
    // 最终工资跟着考勤工资变，列表必须重拉。
    void load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    wageSaving.value = false;
  }
}

// --- 发放标记 ----------------------------------------------------------------

const payoutVisible = ref(false);
const payoutLoading = ref(false);
/** 正在切换的月份：只锁那一行的开关，别的月份照常能点。 */
const payoutPending = ref('');

/**
 * 发放按项目隔离：弹窗里操作的是「哪个项目」，列表里每行按自己所属项目
 * （子部门折回顶级项目）显示发没发。
 */
const payoutDepartmentId = ref(0);
const payoutProjects = computed(() => topProjects.value);
const payoutProjectName = computed(
  () => payoutProjects.value.find((item) => item.id === payoutDepartmentId.value)?.name ?? '',
);

const payoutRows = ref<SalaryPayoutMonth[]>([]);

function formatPayoutMonth(month: string): string {
  const [year = '', monthPart = ''] = month.split('-');
  const date = new Date(Number(year), Number(monthPart) - 1, 1);
  return new Intl.DateTimeFormat(locale.value === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric',
    month: 'long',
  }).format(date);
}

function formatPayoutTime(seconds: number): string {
  if (!seconds) return '';
  return new Intl.DateTimeFormat(locale.value === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(seconds * 1000));
}

/**
 * 默认落在列表当前筛选的项目上；没筛选就取第一个可见项目。
 * 只有一个项目时自动用它 —— 没得选的时候多一个下拉只是噪音。
 */
function defaultPayoutDepartment(): number {
  const ids = payoutProjects.value.map((item) => item.id);
  if (state.departmentId > 0 && ids.includes(state.departmentId)) return state.departmentId;
  return ids[0] ?? 0;
}

async function loadPayouts(): Promise<void> {
  if (payoutDepartmentId.value <= 0) {
    payoutRows.value = [];
    return;
  }
  payoutLoading.value = true;
  try {
    const result = await fetchSalaryPayouts(payoutDepartmentId.value);
    payoutRows.value = result.list;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    payoutLoading.value = false;
  }
}

function openPayout(): void {
  payoutDepartmentId.value = defaultPayoutDepartment();
  payoutVisible.value = true;
  void loadPayouts();
}

/** 换项目就是换一份发放记录：先把旧项目的月份清掉，别在新项目下面闪一下旧状态。 */
function changePayoutDepartment(): void {
  payoutRows.value = [];
  void loadPayouts();
}

/**
 * 切换某个月的发放状态。
 *
 * 立即保存而不是「先改草稿再点保存」：这件事只有「发 / 没发」两种结果，
 * 多一步保存只会让人忘了点，列表上的状态就和实际不一致了。
 */
async function togglePayout(row: SalaryPayoutMonth, paid: boolean): Promise<void> {
  if (payoutPending.value) return;
  if (payoutDepartmentId.value <= 0) return;
  payoutPending.value = row.month;
  try {
    await setSalaryPayout(payoutDepartmentId.value, [row.month], paid);
    row.paid = paid;
    row.paidTime = paid ? Math.floor(Date.now() / 1000) : 0;
    ElMessage.success(
      paid
        ? t('layout.salary.payout.marked', { month: formatPayoutMonth(row.month) })
        : t('layout.salary.payout.unmarked', { month: formatPayoutMonth(row.month) }),
    );
    // 当前列表可能正停在这个月：状态列要立刻跟着变（按行所属项目，不是弹窗里选的这个）。
    if (row.month === monthKey.value) void load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    payoutPending.value = '';
  }
}

// --- 最终差价 ----------------------------------------------------------------

/**
 * 「最终差价」只看**离职且未发完工资**的人：
 * 差价 =（实际日工资 − 考勤日工资）× 当月考勤工时（天），按未发月份累加。
 *
 * 已发薪的月份不计入 —— 那张表就是用来回答「还欠谁多少」的，
 * 发过的钱再混进来只会把数字越加越大。
 */
const diffVisible = ref(false);
const diffLoading = ref(false);
const diffRows = ref<SalaryDiffItem[]>([]);
const diffMonths = ref<string[]>([]);
const diffTotal = ref(0);
const diffTotalDays = ref(0);

async function loadDiffs(): Promise<void> {
  diffLoading.value = true;
  try {
    // 跟列表同样的项目范围与规则，但不受搜索框 / 定薪状态影响：
    // 这是「还有多少没结」，不该因为筛了个关键字就少算几个人。
    const result: SalaryDiffResult = await fetchSalaryDiffs({
      departmentId: state.departmentId,
      month: monthKey.value,
      settings: JSON.stringify(activeSettings.value),
    });
    diffRows.value = result.rows;
    diffMonths.value = result.months;
    diffTotal.value = result.totalDiff;
    diffTotalDays.value = result.totalDays;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    diffLoading.value = false;
  }
}

function openDiff(): void {
  diffVisible.value = true;
  void loadDiffs();
}

/** 差价带符号显示：补钱是正数，往回扣是负数，前面加个 + 号才看得懂方向。 */
function diffText(value: number): string {
  if (!value) return '¥0.00';
  const sign = value > 0 ? '+' : '-';
  const amount = Math.abs(value).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}¥${amount}`;
}

/** 表格里的差价：没填实际工资的人是「—」，不是 0 元。 */
function diffTextOrDash(value: number | null): string {
  if (value === null || value === undefined) return '—';
  return diffText(value);
}

/** 正数是「还要补给这个人」，负数是「要往回扣」；两种情况都得能一眼分开。 */
function diffClass(value: number | null): string {
  if (value === null || value === undefined || value === 0) return '';
  return value > 0 ? 'diff-positive' : 'diff-negative';
}

/** 未发月份压成一行：人多时一列里堆十几个「2026年09月」会看不清重点。 */
function diffMonthsText(raw: unknown): string {
  // 表格插槽给的是 DefaultRow，这里收窄一次（同 settled()）。
  const item = raw as SalaryDiffItem;
  return item.months.map((month) => month.month).join('、');
}

async function load(): Promise<void> {
  if (state.loading) return;
  state.loading = true;
  try {
    const result = await fetchSalaries({
      // 列表不分页：-1 让服务端一次取完当前筛选结果（仍受导出上限保护）。
      limit: NO_PAGINATION,
      keyword: state.keyword,
      departmentId: state.departmentId,
      state: state.salaryState,
      month: monthKey.value,
      settings: JSON.stringify(activeSettings.value),
    });
    state.list = result.list;
    state.total = result.total;
    state.actualSalaryInUse = result.actualSalaryInUse;
    state.deductionSalaryInUse = result.deductionSalaryInUse;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    state.loading = false;
  }
}

function search(): void {
  void load();
}

/** 换项目 = 换一套模板：列表和模板都重新取，导出用的模板按项目各自记着。 */
function changeProject(): void {
  void loadTemplates();
  void load();
}

function reset(): void {
  state.keyword = '';
  state.departmentId = 0;
  state.salaryState = '';
  monthDate.value = new Date();
  // 项目回到「全部」，模板列表也要跟着回到全部项目。
  void loadTemplates();
  void load();
}

async function loadProjects(): Promise<void> {
  projectLoading.value = true;
  try {
    // 走工资自己的接口：项目管理员没有 system/department/index，用部门管理会 401。
    const result = await fetchSalaryProjects();
    departments.value = result.list;
  } catch {
    // 项目列表拉不到不该挡住工资列表：筛选少一个维度，页面照样能用。
    departments.value = [];
  } finally {
    projectLoading.value = false;
  }
}

async function onExport(): Promise<void> {
  if (exporting.value) return;
  exporting.value = true;
  try {
    const file = await exportSalaries({
      keyword: state.keyword,
      departmentId: state.departmentId,
      state: state.salaryState,
      month: monthKey.value,
      settings: JSON.stringify(activeSettings.value),
      // 分页只作用于导出：-1 = 不分段；勾了小计则每段后插小计行，否则插分页符。
      pageSize: activePageSize.value,
      summaryEnabled: summaryEnabled.value === true,
      summaryFields: JSON.stringify(activeSummaryFields.value),
      // 0 / 已删除模板都按系统格式导出：宁可版式普通，也不要一份导不出来的表。
      templateId: selectableTemplates.value.some((item) => item.id === selectedTemplateId.value)
        ? selectedTemplateId.value
        : 0,
    });
    saveBase64File(file);
    // 条数上限是服务端的硬闸（见 salary-service 的 MAX_EXPORT_ROWS），
    // 被截断时必须说清楚，否则拿到文件的人以为这就是全部。
    if (file.truncated) ElMessage.warning(t('layout.salary.exportTruncated', { total: file.total ?? 0 }));
    else ElMessage.success(t('layout.salary.exported', { total: file.total ?? 0 }));
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    exporting.value = false;
  }
}

onMounted(() => {
  void loadProjects();
  void loadTemplates();
  void load();
});
</script>

<template>
  <div class="page-fill">
    <section class="page-content">
      <div class="nomi-page-toolbar salary-toolbar">
        <ElInput
          v-model="state.keyword"
          :placeholder="t('layout.salary.searchPlaceholder')"
          clearable
          class="search"
          @keyup.enter="search"
          @clear="search"
        />
        <ElSelect
          v-model="state.departmentId"
          :loading="projectLoading"
          class="filter-select"
          @change="changeProject"
        >
          <ElOption :label="t('layout.salary.projectAll')" :value="0" />
          <ElOption
            v-for="project in topProjects"
            :key="project.id"
            :label="project.name"
            :value="project.id"
          />
        </ElSelect>
        <ElSelect v-model="state.salaryState" class="filter-select" @change="search">
          <ElOption :label="t('layout.salary.stateAll')" value="" />
          <ElOption :label="t('layout.salary.stateSet')" value="set" />
          <ElOption :label="t('layout.salary.stateUnset')" value="unset" />
        </ElSelect>
        <ElDatePicker
          v-model="monthDate"
          type="month"
          class="filter-month"
          :placeholder="t('layout.salary.monthPlaceholder')"
          :clearable="false"
          :editable="false"
          @change="search"
        />
        <ElButton type="primary" @click="search">{{ t('layout.salary.query') }}</ElButton>
        <ElButton @click="reset">{{ t('layout.salary.reset') }}</ElButton>

        <div class="salary-actions">
          <button type="button" class="nomi-btn" @click="openWageDialog('attendance')">
            <NomiIcon name="wallet" :size="15" />{{ t('layout.salary.wage.attendanceTitle') }}
          </button>
          <button type="button" class="nomi-btn" @click="openWageDialog('actual')">
            <NomiIcon name="wallet" :size="15" />{{ t('layout.salary.wage.actualTitle') }}
          </button>
          <button type="button" class="nomi-btn" @click="openWageDialog('deduction')">
            <NomiIcon name="wallet" :size="15" />{{ t('layout.salary.wage.deductionTitle') }}
          </button>
          <button type="button" class="nomi-btn" @click="openPayout">
            <NomiIcon name="check" :size="15" />{{ t('layout.salary.payout.button') }}
          </button>
          <button type="button" class="nomi-btn" @click="openDiff">
            <NomiIcon name="wallet" :size="15" />{{ t('layout.salary.diff.button') }}
          </button>
          <button type="button" class="nomi-btn nomi-btn--primary" :disabled="exporting" @click="onExport">
            <NomiIcon name="external" :size="15" />{{ t('layout.salary.export') }}
          </button>
          <button type="button" class="nomi-btn" @click="openSettings">
            <NomiIcon name="settings" :size="15" />{{ t('layout.salary.settings.button') }}
          </button>
        </div>
      </div>

      <div ref="tableWrap" class="nomi-table-fill">
        <ElTable
          v-loading="state.loading"
          :height="tableHeight"
          :data="state.list"
          :row-class-name="salaryRowClass"
          row-key="id"
          border
          stripe
          :empty-text="t('layout.salary.empty')"
        >
          <ElTableColumn :label="t('layout.salary.table.seq')" width="62" fixed="left">
            <template #default="{ $index }">{{ rowIndex($index) }}</template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.table.name')" width="150" fixed="left">
            <template #default="{ row }">
              <span>{{ row.nickname || '—' }}</span>
              <span v-if="row.position" class="muted-cell">{{ row.position }}</span>
            </template>
          </ElTableColumn>
          <ElTableColumn
            :label="t('layout.salary.table.project')"
            min-width="180"
            show-overflow-tooltip
          >
            <template #default="{ row }">{{ row.departmentName || '—' }}</template>
          </ElTableColumn>
          <ElTableColumn
            :label="t('layout.salary.table.attendanceSalary')"
            width="130"
            align="right"
            column-key="attendanceSalary"
          >
            <template #default="{ row }"><span class="mono">{{ salaryText(row.attendanceSalary) }}</span></template>
          </ElTableColumn>
          <!-- 有人设了扣除工资才出现这一列（见 hasDeductionSalary）。 -->
          <ElTableColumn
            v-if="hasDeductionSalary"
            :label="t('layout.salary.table.deductionSalary')"
            width="130"
            align="right"
            column-key="deductionSalary"
          >
            <template #default="{ row }">
              <span class="mono">{{ salaryText(row.deductionSalary) }}</span>
            </template>
          </ElTableColumn>
          <!-- 有人设了实际工资才出现这一列（见 hasActualSalary）。 -->
          <ElTableColumn
            v-if="hasActualSalary"
            :label="t('layout.salary.table.actualSalary')"
            width="130"
            align="right"
            column-key="actualSalary"
          >
            <template #default="{ row }"><span class="mono">{{ salaryText(row.actualSalary) }}</span></template>
          </ElTableColumn>
          <ElTableColumn
            :label="t('layout.salary.table.monthHours')"
            width="120"
            align="right"
            column-key="monthDays"
          >
            <template #default="{ row }">
              <span class="mono">{{ daysText(row.monthDays) }}</span>
            </template>
          </ElTableColumn>
          <ElTableColumn
            :label="t('layout.salary.table.finalSalary')"
            width="150"
            align="right"
            column-key="finalSalary"
          >
            <template #default="{ row }">
              <span class="mono salary-strong">{{ salaryText(row.finalSalary) }}</span>
            </template>
          </ElTableColumn>
          <!-- 实际工资那一列出现时，它的最终工资也跟着出现：两个数并排才能对上差价。 -->
          <ElTableColumn
            v-if="hasActualSalary"
            :label="t('layout.salary.table.actualFinalSalary')"
            width="150"
            align="right"
            column-key="actualFinalSalary"
          >
            <template #default="{ row }">
              <span class="mono">{{ salaryText(row.actualFinalSalary) }}</span>
            </template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.table.paid')" width="110">
            <template #default="{ row }">
              <!-- 已发放用绿色：一眼看完这个月还有谁没发；未发放用灰色，不抢注意力。 -->
              <ElTag :type="row.paid ? 'success' : 'info'" effect="light" size="small">
                {{ row.paid ? t('layout.salary.payout.paid') : t('layout.salary.payout.unpaid') }}
              </ElTag>
            </template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.table.state')" width="110">
            <template #default="{ row }">
              <div>
                <ElTag :type="settled(row) ? 'success' : 'info'" effect="light" size="small">
                  {{ settled(row) ? t('layout.salary.stateSet') : t('layout.salary.stateUnset') }}
                </ElTag>
              </div>
            </template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.table.accountStatus')" width="100">
            <template #default="{ row }">
              {{ row.status === 'disable' ? t('layout.salary.accountStatus.disable') : t('layout.salary.accountStatus.enable') }}
            </template>
          </ElTableColumn>
          <!-- 差价放最后：它是「实际工资 − 考勤工资」的结果，看完前面两列才轮到它。 -->
          <ElTableColumn
            v-if="hasActualSalary"
            :label="t('layout.salary.table.diff')"
            width="130"
            align="right"
            column-key="diff"
          >
            <template #default="{ row }">
              <span class="mono" :class="diffClass(row.diff)">{{ diffTextOrDash(row.diff) }}</span>
            </template>
          </ElTableColumn>
        </ElTable>
      </div>

      <!-- 列表不分页：页脚只留一条总数，分页规则只作用于导出。 -->
      <div class="pager">
        <span class="pager-note">
          {{ t('layout.salary.pager.all', { total: state.total }) }}
        </span>
      </div>
    </section>

    <!--
      工资设置：只留导出模板。时间规则与判定开关都在考勤页维护 ——
      两处都能改同一份偏好时，出了「工时对不上」根本分不清是哪边生效。
    -->
    <ElDrawer
      v-model="settingsVisible"
      class="nomi-salary-settings"
      :title="t('layout.salary.settings.title')"
      :size="isMobile ? '94%' : '560px'"
      append-to-body
      destroy-on-close
    >
      <div class="settings-section">
        <h3 class="settings-title">{{ t('layout.salary.settings.pagingTitle') }}</h3>

        <div class="setting-row">
          <span class="setting-label">{{ t('layout.salary.settings.pageSize') }}</span>
          <!-- 手工输入，不受档位限制；-1 是「导出不分段」的约定值 -->
          <ElInputNumber
            v-model="draftPageSize"
            class="setting-number"
            :min="-1"
            :max="MAX_PAGE_SIZE"
            :step="1"
            :controls="false"
          />
          <span class="setting-unit">{{ t('layout.salary.settings.pageSizeUnit') }}</span>
        </div>
        <p class="settings-hint">{{ t('layout.salary.settings.pageSizeHint') }}</p>

        <div class="setting-row">
          <span class="setting-label">{{ t('layout.salary.settings.summary') }}</span>
          <ElSwitch v-model="draftSummaryEnabled" />
          <!--
            小计字段的入口收在一个图标按钮里：勾选项不多，但常驻展开会把
            这块撑得比导出模板还高。按钮上的数字 = 已勾选几列。
          -->
          <ElPopover trigger="click" placement="bottom-end" :width="230">
            <template #reference>
              <button type="button" class="nomi-btn summary-pick" :disabled="!draftSummaryEnabled">
                <NomiIcon name="sliders" :size="15" />
                <span>{{ t('layout.salary.settings.summaryPick') }}</span>
                <em v-if="draftSummaryFields.length">{{ draftSummaryFields.length }}</em>
              </button>
            </template>
            <p class="summary-pop-hint">{{ t('layout.salary.settings.summaryPickHint') }}</p>
            <ElCheckboxGroup v-model="draftSummaryFields" class="summary-fields">
              <ElCheckbox v-for="item in summaryFieldOptions" :key="item.field" :value="item.field">
                {{ item.label }}
              </ElCheckbox>
            </ElCheckboxGroup>
          </ElPopover>
        </div>
        <p class="settings-hint">
          {{
            draftSummaryFields.length
              ? t('layout.salary.settings.summaryPicked', { fields: pickedSummaryText })
              : t('layout.salary.settings.summaryNone')
          }}
        </p>
      </div>

      <div class="settings-section">
        <h3 class="settings-title">{{ t('layout.salary.settings.templateTitle') }}</h3>
        <p class="settings-hint">{{ t('layout.salary.settings.templateHint') }}</p>
        <!-- 模板按项目区分：列表跟着页面上方的项目筛选走，不同项目各用各的版式。 -->
        <p class="settings-hint">{{ t('layout.salary.settings.templateProjectHint') }}</p>
        <div class="template-upload">
          <ElUpload
            action="#"
            accept=".xlsx"
            multiple
            :auto-upload="false"
            :show-file-list="false"
            :disabled="templateUploading || state.departmentId <= 0"
            :on-change="onTemplateChange"
          >
            <ElButton :loading="templateUploading" :disabled="state.departmentId <= 0">
              {{ t('layout.salary.settings.upload') }}
            </ElButton>
          </ElUpload>
          <span class="settings-hint">
            {{
              state.departmentId > 0
                ? t('layout.salary.settings.formats')
                : t('layout.salary.settings.uploadNeedProject')
            }}
          </span>
        </div>

        <div class="template-pick">
          <span class="template-pick-label">{{ t('layout.salary.settings.templateUse') }}</span>
          <ElSelect v-model="draftTemplateId" class="template-select">
            <ElOption :label="t('layout.salary.settings.templateSystem')" :value="0" />
            <ElOption
              v-for="item in selectableTemplates"
              :key="item.id"
              :label="item.name"
              :value="item.id"
            />
          </ElSelect>
        </div>

        <ul v-if="templates.length" class="template-list">
          <li v-for="item in templates" :key="item.id" class="template-item">
            <span class="template-name" :title="item.fileName">{{ item.name }}</span>
            <!-- 通用模板（升级前上传的）对所有项目可见，单独标出来免得误会成项目模板。 -->
            <em class="template-scope">
              {{ item.departmentId > 0 ? item.departmentName : t('layout.salary.settings.templateGlobal') }}
            </em>
            <em class="template-meta">
              {{ formatSize(item.size) }} · {{ item.creatorName || '—' }}
            </em>
            <button type="button" class="nomi-btn template-map" @click="openMapping(item)">
              {{ t('layout.salary.settings.mapping') }}
            </button>
            <button type="button" class="nomi-btn template-remove" @click="removeTemplate(item)">
              {{ t('auth.action.delete') }}
            </button>
          </li>
        </ul>
        <p v-else-if="!templateLoading" class="settings-hint">
          {{ t('layout.salary.settings.templateEmpty') }}
        </p>
      </div>

      <template #footer>
        <ElButton @click="settingsVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" @click="saveSettings">{{ t('auth.common.save') }}</ElButton>
      </template>
    </ElDrawer>

    <!--
      模板列对应关系：左侧是模板表头原样提取出来的文字（带列号），
      右侧选这一列要填什么。配过之后导出就按列号填，不再靠猜列名。
    -->
    <ElDialog
      v-model="mappingVisible"
      class="nomi-salary-mapping"
      :title="t('layout.salary.settings.mappingTitle')"
      :width="isMobile ? '94%' : '760px'"
      append-to-body
      align-center
    >
      <p class="settings-hint mapping-hint">
        {{ t('layout.salary.settings.mappingHint', { name: mappingTarget?.name ?? '' }) }}
      </p>
      <!-- 写法速查：表格里把「写法 → 说明 → 导出效果」摆一起，比一段说明好查 -->
      <ElButton link type="primary" class="mapping-formula-help" @click="formulaHelpVisible = true">
        {{ t('layout.salary.settings.formulaHelpLink') }}
      </ElButton>
      <p class="settings-hint mapping-formula-hint">
        {{ t('layout.salary.settings.mappingFormulaHint') }}
      </p>

      <div v-loading="mappingLoading" class="mapping-list">
        <div v-for="row in mappingRows" :key="row.column" class="mapping-row">
          <span class="mapping-column">{{ columnLetter(row.column) }}</span>
          <span class="mapping-label" :title="row.label">{{ row.label }}</span>
          <ElSelect
            v-model="row.field"
            class="mapping-select"
            :disabled="Boolean(row.formula.trim())"
            @change="row.formula = ''"
          >
            <ElOption :label="t('layout.salary.settings.mappingNone')" value="" />
            <ElOption
              v-for="option in mappingFieldOptions"
              :key="option.value"
              :label="option.label"
              :value="option.value"
            />
          </ElSelect>
          <ElInput
            :model-value="row.field ? `={${t(MAPPING_FIELD_LABELS[row.field])}}` : row.formula"
            class="mapping-formula"
            :placeholder="t('layout.salary.settings.mappingFormulaPlaceholder')"
            :readonly="Boolean(row.field)"
            :clearable="!row.field"
            @update:model-value="row.formula = $event"
          />
        </div>
        <p v-if="!mappingLoading && mappingRows.length === 0" class="settings-hint">
          {{ t('layout.salary.settings.mappingEmpty') }}
        </p>
      </div>

      <template #footer>
        <ElButton @click="mappingVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="mappingSaving" @click="saveMapping">
          {{ t('auth.common.save') }}
        </ElButton>
      </template>
    </ElDialog>

    <!--
      写法速查：映射弹窗里点一行小字打开。
      表格三列「写法 / 说明 / 导出效果」，把公式、if 判断、文本、限定行数都摆在一起，
      比在说明段落里翻花括号好查；示例里的花括号是普通字符串，不参与模板取值。
    -->
    <ElDialog
      v-model="formulaHelpVisible"
      class="nomi-salary-formula-help"
      :title="t('layout.salary.settings.formulaHelpTitle')"
      :width="isMobile ? '94%' : '760px'"
      append-to-body
      align-center
    >
      <p class="settings-hint formula-help-intro">
        {{ t('layout.salary.settings.formulaHelpIntro') }}
      </p>
      <div class="formula-help-scroll">
        <table class="formula-help-table">
          <thead>
            <tr>
              <th>{{ t('layout.salary.settings.formulaHelpSyntax') }}</th>
              <th>{{ t('layout.salary.settings.formulaHelpMeaning') }}</th>
              <th>{{ t('layout.salary.settings.formulaHelpEffect') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in formulaHelpRows" :key="row.key">
              <td><code>{{ row.syntax }}</code></td>
              <td>{{ row.meaning }}</td>
              <td><code v-if="row.code">{{ row.effect }}</code><template v-else>{{ row.effect }}</template></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="settings-hint formula-help-note">
        {{ t('layout.salary.settings.formulaHelpNote') }}
      </p>
    </ElDialog>

    <!--
      工资设置：上面按岗位批量填入（同一岗位往往一个价），下面逐人微调。
      批量只改草稿，保存前不会动库，所以填错了直接关掉就行。
    -->
    <ElDialog
      v-model="wageVisible"
      class="nomi-salary-wage"
      :title="wageTitle"
      :width="isMobile ? '94%' : '860px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <p class="settings-hint wage-hint">
        {{ t(isDeductionWage ? 'layout.salary.wage.deductionHint' : 'layout.salary.wage.hint') }}
      </p>

      <div class="wage-batch">
        <span class="wage-batch-label">{{ t('layout.salary.wage.batchLabel') }}</span>
        <ElSelect
          v-model="batchPosition"
          class="wage-batch-select"
          :placeholder="t('layout.salary.wage.positionPlaceholder')"
          filterable
          clearable
        >
          <ElOption v-for="item in positionOptions" :key="item" :label="item" :value="item" />
        </ElSelect>
        <ElInputNumber
          v-model="batchAmount"
          class="wage-batch-amount"
          :min="0"
          :max="999999"
          :precision="2"
          :controls="false"
          :placeholder="t('layout.salary.wage.amountPlaceholder')"
        />
        <span class="wage-unit">
          {{ t(isDeductionWage ? 'layout.salary.wage.deductionUnit' : 'layout.salary.wage.unit') }}
        </span>
        <ElButton type="primary" plain @click="fillByPosition">
          {{ t('layout.salary.wage.batchFill') }}
        </ElButton>
      </div>

      <div class="wage-search">
        <ElInput
          v-model="wageKeyword"
          class="wage-search-input"
          :placeholder="t('layout.salary.wage.searchPlaceholder')"
          clearable
        />
        <span class="wage-count">
          {{ t('layout.salary.wage.total', { total: filteredWageRows.length }) }}
          <em v-if="wageChangedCount">{{ t('layout.salary.wage.changed', { count: wageChangedCount }) }}</em>
        </span>
      </div>

      <div v-loading="wageLoading" class="wage-table">
        <ElTable :data="filteredWageRows" height="360" border :empty-text="t('layout.salary.wage.empty')">
          <ElTableColumn :label="t('layout.salary.wage.person')" width="130" fixed="left">
            <template #default="{ row }">
              <span>{{ row.nickname || '—' }}</span>
              <span v-if="row.status === 'disable'" class="wage-disabled">
                {{ t('layout.salary.accountStatus.disable') }}
              </span>
            </template>
          </ElTableColumn>
          <ElTableColumn
            :label="t('layout.salary.wage.project')"
            min-width="160"
            show-overflow-tooltip
          >
            <template #default="{ row }">{{ row.departmentName || '—' }}</template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.wage.position')" width="120">
            <template #default="{ row }">{{ row.position || '—' }}</template>
          </ElTableColumn>
          <ElTableColumn
            :label="
              wageField === 'attendance'
                ? t('layout.salary.wage.attendanceAmount')
                : wageField === 'actual'
                  ? t('layout.salary.wage.actualAmount')
                  : t('layout.salary.wage.deductionAmount')
            "
            width="200"
            align="right"
          >
            <template #default="{ row }">
              <ElInputNumber
                :model-value="wageDrafts.get(row.id) ?? null"
                class="wage-input"
                :min="0"
                :max="999999"
                :precision="2"
                :controls="false"
                @update:model-value="(value) => setWageDraft(row.id, value as number | null)"
              />
            </template>
          </ElTableColumn>
        </ElTable>
      </div>

      <template #footer>
        <ElButton @click="wageVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="wageSaving" @click="saveWages">
          {{ t('auth.common.save') }}
        </ElButton>
      </template>
    </ElDialog>

    <!--
      发放标记：一个月一行。切换开关立即保存 —— 这只有「发 / 没发」两种结果，
      再多一步「保存」只会让人忘了点，列表状态和实际就对不上了。
    -->
    <ElDialog
      v-model="payoutVisible"
      class="nomi-salary-payout"
      :title="t('layout.salary.payout.title')"
      :width="isMobile ? '94%' : '520px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <p class="settings-hint payout-hint">{{ t('layout.salary.payout.hint') }}</p>

      <!--
        多项目时才能选：账号只管一个项目时，发放本来就是这个项目的，
        多一个下拉只是噪音；一个项目都没有时也没法标记。
      -->
      <div v-if="payoutProjects.length > 1" class="payout-project">
        <span class="payout-project-label">{{ t('layout.salary.payout.department') }}</span>
        <ElSelect
          v-model="payoutDepartmentId"
          class="payout-project-select"
          @change="changePayoutDepartment"
        >
          <ElOption
            v-for="project in payoutProjects"
            :key="project.id"
            :label="project.name"
            :value="project.id"
          />
        </ElSelect>
      </div>
      <p v-else-if="payoutProjects.length === 1" class="payout-project-note">
        {{ t('layout.salary.payout.departmentFixed', { name: payoutProjectName }) }}
      </p>
      <p v-else class="payout-project-note">{{ t('layout.salary.payout.noProject') }}</p>

      <div v-loading="payoutLoading" class="payout-list">
        <div v-for="item in payoutRows" :key="item.month" class="payout-row">
          <div class="payout-month">
            <strong>{{ formatPayoutMonth(item.month) }}</strong>
            <em v-if="item.paid && item.paidTime" class="payout-meta">
              {{
                t('layout.salary.payout.markedBy', {
                  operator: item.operatorName || '—',
                  time: formatPayoutTime(item.paidTime),
                })
              }}
            </em>
          </div>
          <ElTag :type="item.paid ? 'success' : 'info'" effect="light" size="small">
            {{ item.paid ? t('layout.salary.payout.paid') : t('layout.salary.payout.unpaid') }}
          </ElTag>
          <ElSwitch
            :model-value="item.paid"
            :loading="payoutPending === item.month"
            :disabled="payoutDepartmentId <= 0"
            @update:model-value="(value) => togglePayout(item, Boolean(value))"
          />
        </div>
        <p v-if="!payoutLoading && payoutRows.length === 0" class="settings-hint">
          {{ t('layout.salary.payout.empty') }}
        </p>
      </div>

      <template #footer>
        <ElButton @click="payoutVisible = false">{{ t('auth.common.close') }}</ElButton>
      </template>
    </ElDialog>

    <!--
      最终差价：还欠离职员工多少钱 = 各未发月份的（实际日薪 − 考勤日薪）× 当月工时（天）累加。
      只列「已离职 + 两种工资都填了」的人；发过的月份不进这张表，所以点完发放这里会自己变少。
    -->
    <ElDialog
      v-model="diffVisible"
      class="nomi-salary-diff"
      :title="t('layout.salary.diff.title')"
      :width="isMobile ? '94%' : '780px'"
      append-to-body
      align-center
      destroy-on-close
    >
      <p class="settings-hint diff-hint">{{ t('layout.salary.diff.hint') }}</p>

      <div class="diff-summary">
        <span>{{ t('layout.salary.diff.people', { count: diffRows.length }) }}</span>
        <span v-if="diffMonths.length" class="diff-summary-months">
          {{ t('layout.salary.diff.months', { months: diffMonths.join('、') }) }}
        </span>
        <span class="diff-summary-total">
          {{ t('layout.salary.diff.total') }}
          <em :class="diffClass(diffTotal)">{{ diffText(diffTotal) }}</em>
        </span>
      </div>

      <div v-loading="diffLoading" class="diff-table">
        <ElTable :data="diffRows" height="380" border :empty-text="t('layout.salary.diff.empty')">
          <!-- 展开看月份明细：平时只用几个数字回答「谁、欠多少」。 -->
          <ElTableColumn type="expand">
            <template #default="{ row }">
              <div class="diff-months">
                <div v-for="item in row.months" :key="item.month" class="diff-month">
                  <span class="diff-month-key">{{ item.month }}</span>
                  <span class="mono">
                    {{ daysText(item.days) }} {{ t('layout.salary.diff.dayUnit') }}
                  </span>
                  <span class="mono" :class="diffClass(item.diff)">{{ diffText(item.diff) }}</span>
                </div>
              </div>
            </template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.diff.person')" width="130" fixed="left">
            <template #default="{ row }">
              <span>{{ row.nickname || '—' }}</span>
              <span v-if="row.resignDate" class="muted-cell">{{ row.resignDate }}</span>
            </template>
          </ElTableColumn>
          <ElTableColumn
            :label="t('layout.salary.diff.project')"
            min-width="150"
            show-overflow-tooltip
          >
            <template #default="{ row }">{{ row.departmentName || '—' }}</template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.diff.unpaidMonths')" min-width="220">
            <template #default="{ row }">
              <span class="diff-month-text" :title="diffMonthsText(row)">{{ diffMonthsText(row) }}</span>
              <em class="diff-month-count">
                {{ t('layout.salary.diff.monthCount', { count: row.monthCount }) }}
              </em>
            </template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.diff.days')" width="110" align="right">
            <template #default="{ row }">
              <span class="mono">{{ daysText(row.days) }}</span>
            </template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.diff.amount')" width="140" align="right">
            <template #default="{ row }">
              <span class="mono" :class="diffClass(row.diff)">{{ diffText(row.diff) }}</span>
            </template>
          </ElTableColumn>
        </ElTable>
      </div>

      <template #footer>
        <ElButton @click="diffVisible = false">{{ t('auth.common.close') }}</ElButton>
      </template>
    </ElDialog>
  </div>
</template>

<style scoped>
.search {
  width: 220px;
}

.filter-select {
  width: 150px;
}

.filter-month {
  width: 150px;
}

/* 两个操作按钮靠右；筛选那一组留在左边，和系统日志的工具条手感一致。 */
.salary-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-left: auto;
}

.salary-actions .nomi-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.mono {
  font-family: var(--nomi-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}

.salary-strong {
  color: var(--fg);
  font-weight: 600;
}

/* 差价：正数（要补给员工）用红、负数（要往回扣）用绿，和涨跌同一套直觉。 */
.diff-positive {
  color: var(--el-color-danger);
  font-weight: 600;
}

.diff-negative {
  color: var(--el-color-success);
}

/* 分页与用户管理一致：靠右、与表体留 14px。 */
.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 14px;
}

/* 不分页时的页脚：只有一条总数，和分页器同一水平线、同一个位置 */
.pager-note {
  color: var(--fg-muted);
  font-size: 13px;
  line-height: 32px;
}

/*
 * 小计行：每页数据最后一条下面那一行，翻页就跟着换一批数。
 * 背景比资料行深一档、字加粗，扫一眼就能和上面的员工行分开。
 */
.nomi-table-fill :deep(.el-table__footer-wrapper td.el-table__cell) {
  background-color: var(--el-fill-color-light);
  color: var(--fg);
  font-weight: 600;
}

.muted-cell {
  display: block;
  color: var(--fg-muted);
  font-size: 11px;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diff-hint {
  margin-bottom: 10px;
}

.diff-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  align-items: baseline;
  margin-bottom: 10px;
  color: var(--fg-muted);
  font-size: 12px;
}

.diff-summary-total {
  margin-left: auto;
  color: var(--fg);
}

.diff-summary-total em {
  margin-left: 6px;
  font-size: 15px;
  font-style: normal;
  font-weight: 600;
}

.diff-table {
  min-height: 160px;
}

.diff-months {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 12px 6px 48px;
}

.diff-month {
  display: grid;
  grid-template-columns: 110px 120px 1fr;
  gap: 12px;
  align-items: baseline;
  font-size: 12px;
}

.diff-month-key {
  color: var(--fg);
  font-weight: 500;
}

.diff-month-text {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diff-month-count {
  color: var(--fg-muted);
  font-size: 11px;
  font-style: normal;
}

/*
 * 离职人员整行标红。斑马纹的背景写在 td 上，所以这里也覆盖 td，
 * 否则 stripe 的浅灰会把红色盖掉一半。
 */
.nomi-table-fill :deep(.el-table__body tr.is-resigned > td.el-table__cell) {
  background-color: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
}

.nomi-table-fill :deep(.el-table__body tr.is-resigned:hover > td.el-table__cell) {
  background-color: var(--el-color-danger-light-8);
}

/* 最终工资原本用 --fg 强调，离职行整体变红后要跟着走，否则一块黑字很扎眼。 */
.nomi-table-fill :deep(tr.is-resigned .salary-strong) {
  color: inherit;
}

@media (max-width: 800px) {
  /* 搜索框独占一行，两个下拉并排；再窄也只是下拉变窄，不会把工具条拉成一长列。 */
  .search {
    width: 100%;
  }

  .filter-select,
  .filter-month {
    flex: 1 1 140px;
    width: auto;
  }

  /* 窄屏让操作按钮独占一行、等分宽度：和考勤页的两行工具条保持一致。 */
  .salary-actions {
    width: 100%;
    margin-left: 0;
  }

  .salary-actions .nomi-btn {
    flex: 1;
    justify-content: center;
  }
}

/* --- 工资设置抽屉 -----------------------------------------------------------
 * 与考勤设置同构：抽屉高度就是视口高度，内容自己滚，底部按钮钉在底边。
 */
.nomi-salary-settings :deep(.el-drawer__header) {
  margin-bottom: 0;
  padding: 16px 20px;
  border-bottom: 1px solid var(--nomi-border);
  color: var(--fg);
  font-weight: 600;
}

.nomi-salary-settings :deep(.el-drawer__body) {
  padding: 18px 20px;
}

.nomi-salary-settings :deep(.el-drawer__footer) {
  padding: 12px 20px;
  border-top: 1px solid var(--nomi-border);
}

.settings-title {
  margin: 0 0 12px;
  font-size: 14px;
  font-weight: 600;
}

/* 两个区块之间加一条分隔线：规则区和模板区是两件事，贴在一起会读成一块。 */
.settings-section + .settings-section {
  margin-top: 24px;
  padding-top: 20px;
  border-top: 1px solid var(--nomi-border);
}

.setting-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
}

.setting-label {
  font-size: 13px;
  white-space: nowrap;
}

.setting-number {
  width: 110px;
}

.setting-unit {
  color: var(--fg-muted);
  font-size: 12px;
  white-space: nowrap;
}

.summary-pick {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.summary-pick:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* 已勾选的小计列数：贴在图标按钮尾部，不点开也知道选了几列。 */
.summary-pick em {
  padding: 0 5px;
  border-radius: 8px;
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
  font-size: 11px;
  font-style: normal;
  line-height: 16px;
}

.summary-pop-hint {
  margin: 0 0 8px;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
}

.summary-fields {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.summary-fields .el-checkbox {
  margin-right: 0;
}

.settings-hint {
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

.template-pick {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 14px;
}

.template-pick-label {
  font-size: 13px;
  white-space: nowrap;
}

.template-select {
  flex: 1;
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

/* 模板归属项目的小标签：与「文件大小 · 上传人」区分开，别混成一段文字。 */
.template-scope {
  flex: none;
  padding: 1px 8px;
  color: var(--fg-muted);
  font-size: 11px;
  font-style: normal;
  line-height: 18px;
  white-space: nowrap;
  background: var(--bg-subtle);
  border-radius: 9px;
}

.template-remove {
  flex: none;
}

/* 「对应关系」和「删除」并排：删除在最右，避免误点 */
.template-map {
  flex: none;
}

/* --- 模板列对应关系 --------------------------------------------------------- */
.mapping-hint {
  margin: 0 0 4px;
}

.mapping-formula-hint {
  margin: 0 0 8px;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
}

/* 写法速查入口：说明下面的一行小字，点开就是表格 */
.mapping-formula-help {
  margin: 0 0 8px;
  padding: 0;
  font-size: 12px;
  line-height: 1.5;
}

.formula-help-intro {
  margin: 0 0 10px;
}

/* 三列都不宽，手机上整表横向滚动，别把数字挤成两行 */
.formula-help-scroll {
  max-height: 48vh;
  overflow: auto;
  border: 1px solid var(--nomi-border);
  border-radius: 6px;
}

.formula-help-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  line-height: 1.6;
}

.formula-help-table th,
.formula-help-table td {
  padding: 8px 10px;
  text-align: left;
  vertical-align: top;
  border-bottom: 1px solid var(--nomi-border);
}

.formula-help-table th {
  position: sticky;
  top: 0;
  color: var(--fg-muted);
  font-weight: 500;
  white-space: nowrap;
  /* 表头滚动时压住下面的行，得用实色，不能是 transparent */
  background: var(--el-bg-color-overlay, var(--bg-subtle));
}

.formula-help-table tbody tr:last-child td {
  border-bottom: none;
}

.formula-help-table td:first-child,
.formula-help-table td:last-child {
  white-space: nowrap;
}

.formula-help-table code {
  font-family: var(--nomi-font-mono, monospace);
  font-size: 12px;
  word-break: keep-all;
}

.formula-help-note {
  margin: 10px 0 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
}

.mapping-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 80px;
  max-height: 52vh;
  overflow: auto;
}

.mapping-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

/* 列号只用来说明「表里第几列」，弱化到辅助信息的位置 */
.mapping-column {
  flex: none;
  width: 28px;
  color: var(--fg-muted);
  font-family: var(--nomi-font-mono, monospace);
  font-size: 12px;
  text-align: center;
}

.mapping-label {
  flex: 1 1 120px;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mapping-select {
  flex: none;
  width: 150px;
}

/* 下拉右侧的公式输入：填了公式就代替下拉，按行号展开后写进单元格 */
.mapping-formula {
  flex: 1 1 190px;
  min-width: 150px;
}

/* --- 工资设置弹窗 ----------------------------------------------------------- */
.wage-hint {
  margin: 0 0 12px;
}

.wage-batch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--nomi-border);
  border-radius: 8px;
  background: var(--nomi-bg-soft, transparent);
}

.wage-batch-label {
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
}

.wage-batch-select {
  width: 160px;
}

.wage-batch-amount {
  width: 120px;
}

.wage-unit {
  color: var(--fg-muted);
  font-size: 12px;
  white-space: nowrap;
}

.wage-search {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 12px 0 10px;
}

.wage-search-input {
  width: 240px;
}

.wage-count {
  color: var(--fg-muted);
  font-size: 12px;
}

.wage-count em {
  margin-left: 6px;
  color: var(--el-color-warning);
  font-style: normal;
}

.wage-table :deep(.el-table__cell) {
  padding: 6px 0;
}

.wage-input {
  width: 100%;
}

/* 数字框去掉上下箭头后只剩输入区，右对齐和金额列的表头一致。 */
.wage-input :deep(.el-input__inner) {
  text-align: right;
}

.wage-disabled {
  display: block;
  color: var(--fg-muted);
  font-size: 11px;
  line-height: 1.3;
}

/* --- 发放标记弹窗 ----------------------------------------------------------- */
.payout-hint {
  margin: 0 0 10px;
}

.payout-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 420px;
  overflow: auto;
}

/* 项目选择：和下面的月份行同宽，切换后整块列表换一份记录。 */
.payout-project {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.payout-project-label {
  font-size: 13px;
  white-space: nowrap;
}

.payout-project-select {
  width: 220px;
}

.payout-project-note {
  margin: 0 0 12px;
  color: var(--fg-muted);
  font-size: 12.5px;
}

.payout-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border: 1px solid var(--nomi-border);
  border-radius: 8px;
}

.payout-month {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.payout-month strong {
  font-size: 13px;
  font-weight: 500;
}

.payout-meta {
  color: var(--fg-muted);
  font-size: 11.5px;
  font-style: normal;
}

@media (max-width: 640px) {
  .wage-batch-select,
  .wage-batch-amount {
    flex: 1 1 120px;
    width: auto;
  }

  .wage-search-input {
    flex: 1;
    width: auto;
  }
}
</style>
