<script setup lang="ts">
/**
 * 工资管理：一行一个账号、一个月一张表。
 *
 * 金额来自用户管理里的「考勤工资 / 实际工资」，工时来自考勤打卡记录：
 * 选定月份后，服务端按考勤页同一份判定规则算出当月工时，
 * 最终工资 = 工时 ÷ 标准日工时 × 考勤日工资（考勤工资是日薪）。
 *
 * 版式与系统日志的列表保持一致：工具条（筛选 + 查询/重置）→ 表体 → 分页，
 * 右侧固定「导出工资表 / 设置」。滚轮留在表体里，翻页时工具条和分页不跟着动。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { useStorage } from '@vueuse/core';
import {
  ElButton,
  ElCheckbox,
  ElDatePicker,
  ElDrawer,
  ElInput,
  ElInputNumber,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElPagination,
  ElSelect,
  ElTable,
  ElTableColumn,
  ElTag,
  ElTimeSelect,
  ElUpload,
  type UploadFile,
} from 'element-plus';
import NomiIcon from '../../../components/layout/NomiIcon.vue';
import NomiFieldTip from '../../../components/layout/NomiFieldTip.vue';
import { useFillTable } from '../../../composables/useFillTable';
import { useMobileLayout } from '../../../composables/useMobileLayout';
import {
  deleteSalaryTemplate,
  exportSalaries,
  fetchSalaryProjects,
  fetchSalaryTemplates,
  fetchSalaries,
  uploadSalaryTemplate,
  type SalaryTemplateItem,
} from '../../../services/salary';
import type { DepartmentItem } from '../../../types/permission';
import type { SalaryItem, SalaryState } from '../../../types/salary';
import { saveBase64File } from '../../../utils/download';
import {
  ATTENDANCE_SETTINGS_KEY,
  cloneSettings,
  createDefaultSettings,
  normalizeSettings,
  type AttendanceSettings,
} from '../../../utils/attendance-settings';

definePageMeta({ layout: 'admin', keepalive: true, pageFill: true });
defineOptions({ name: 'NomiAdminSalary' });

const { t } = useI18n();
const { wrapRef: tableWrap, tableHeight } = useFillTable();
const { isMobile } = useMobileLayout();
useHead({ title: computed(() => t('layout.menu.salary')) });

/**
 * 判定规则和考勤页共用同一个存储键：两页各存一份，
 * 「日历上 8 小时、工资表按 7.5 小时发」这种事迟早会发生。
 */
const storedSettings = useStorage<AttendanceSettings>(
  ATTENDANCE_SETTINGS_KEY,
  createDefaultSettings(),
);
const activeSettings = computed(() => normalizeSettings(storedSettings.value));

// --- 设置（判定规则 + 导出模板）-----------------------------------------------

const settingsVisible = ref(false);
const draftSettings = ref<AttendanceSettings>(normalizeSettings(storedSettings.value));

const templates = ref<SalaryTemplateItem[]>([]);
const templateLoading = ref(false);
const templateUploading = ref(false);
/** 导出使用的模板 id：0 = 系统默认格式。存本地，换页面不用每次重选。 */
const selectedTemplateId = useStorage<number>('nomi-salary-template', 0);
const draftTemplateId = ref(0);

async function loadTemplates(): Promise<void> {
  templateLoading.value = true;
  try {
    const result = await fetchSalaryTemplates();
    templates.value = result.list;
    // 之前选的模板被删了：静默回落到默认格式，别让导出一直报「模板不存在」。
    if (draftTemplateId.value !== 0 && !result.list.some((item) => item.id === draftTemplateId.value)) {
      draftTemplateId.value = 0;
    }
    if (selectedTemplateId.value !== 0 && !result.list.some((item) => item.id === selectedTemplateId.value)) {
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
  draftSettings.value = normalizeSettings(storedSettings.value);
  draftTemplateId.value = selectedTemplateId.value;
  settingsVisible.value = true;
  void loadTemplates();
}

function saveSettings(): void {
  storedSettings.value = cloneSettings(draftSettings.value);
  selectedTemplateId.value = draftTemplateId.value;
  settingsVisible.value = false;
  ElMessage.success(t('layout.salary.settings.saved'));
  // 判定规则改了，工时和最终工资都得重算。
  void load();
}

function resetSettings(): void {
  draftSettings.value = createDefaultSettings();
  draftTemplateId.value = 0;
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
  templateUploading.value = true;
  try {
    const created = await uploadSalaryTemplate(file);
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

const state = reactive({
  list: [] as SalaryItem[],
  total: 0,
  page: 1,
  size: 20,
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

/** 工时统一保留一位小数：半天的活不该显示成 4.999999。 */
function hoursText(value: number): string {
  return `${value.toFixed(1)} h`;
}

/** 表格插槽给的是 DefaultRow，这里收窄一次：调用方不必在模板里到处写 as。 */
function settled(raw: unknown): boolean {
  const item = raw as SalaryItem;
  return item.attendanceSalary !== null || item.actualSalary !== null;
}

function rowIndex(index: number): number {
  return (state.page - 1) * state.size + index + 1;
}

async function load(): Promise<void> {
  if (state.loading) return;
  state.loading = true;
  try {
    const result = await fetchSalaries({
      page: state.page,
      limit: state.size,
      keyword: state.keyword,
      departmentId: state.departmentId,
      state: state.salaryState,
      month: monthKey.value,
      settings: JSON.stringify(activeSettings.value),
    });
    state.list = result.list;
    state.total = result.total;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    state.loading = false;
  }
}

function search(): void {
  state.page = 1;
  void load();
}

function reset(): void {
  state.keyword = '';
  state.departmentId = 0;
  state.salaryState = '';
  monthDate.value = new Date();
  state.page = 1;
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
      // 0 / 已删除模板都按系统格式导出：宁可版式普通，也不要一份导不出来的表。
      templateId: templates.value.some((item) => item.id === selectedTemplateId.value)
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
          @change="search"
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
          <button type="button" class="nomi-btn nomi-btn--primary" :disabled="exporting" @click="onExport">
            <NomiIcon name="external" :size="15" />{{ t('layout.salary.export') }}
          </button>
          <button type="button" class="nomi-btn" @click="openSettings">
            <NomiIcon name="settings" :size="15" />{{ t('layout.salary.settings') }}
          </button>
        </div>
      </div>

      <div ref="tableWrap" class="nomi-table-fill">
        <ElTable
          v-loading="state.loading"
          :height="tableHeight"
          :data="state.list"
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
          <ElTableColumn :label="t('layout.salary.table.attendanceSalary')" width="130" align="right">
            <template #default="{ row }"><span class="mono">{{ salaryText(row.attendanceSalary) }}</span></template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.table.monthHours')" width="120" align="right">
            <template #default="{ row }">
              <span class="mono">{{ hoursText(row.monthHours) }}</span>
            </template>
          </ElTableColumn>
          <ElTableColumn :label="t('layout.salary.table.finalSalary')" width="150" align="right">
            <template #default="{ row }">
              <span class="mono salary-strong">{{ salaryText(row.finalSalary) }}</span>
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
        </ElTable>
      </div>

      <div class="pager">
        <ElPagination
          v-model:current-page="state.page"
          v-model:page-size="state.size"
          :total="state.total"
          :page-sizes="[10, 20, 50]"
          layout="total, sizes, prev, pager, next"
          background
          @size-change="search"
          @current-change="load"
        />
      </div>
    </section>

    <!--
      工资设置：与考勤页的设置同一个路数（时间规则 / 判定规则 / 导出模板），
      规则直接读写考勤页的那份本地偏好，保证两页工时一致。
    -->
    <ElDrawer
      v-model="settingsVisible"
      class="nomi-salary-settings"
      :title="t('layout.salary.settings.title')"
      :size="isMobile ? '94%' : '600px'"
      append-to-body
      destroy-on-close
    >
      <div class="settings-section">
        <h3 class="settings-title">{{ t('layout.salary.settings.timeTitle') }}</h3>
        <div class="time-rule-head">
          <span />
          <span>{{ t('layout.salary.settings.time') }}</span>
          <span>{{ t('layout.salary.settings.late') }}</span>
          <span>{{ t('layout.salary.settings.early') }}</span>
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
          <span class="time-number">
            <ElInputNumber v-model="rule.late" :min="0" :max="240" controls-position="right" />
            <span class="time-unit">{{ t('layout.salary.settings.minute') }}</span>
          </span>
          <span class="time-number">
            <ElInputNumber v-model="rule.early" :min="0" :max="240" controls-position="right" />
            <span class="time-unit">{{ t('layout.salary.settings.minute') }}</span>
          </span>
        </div>
        <p class="settings-hint">{{ t('layout.salary.settings.overtimeHint') }}</p>
      </div>

      <div class="settings-section">
        <h3 class="settings-title">{{ t('layout.salary.settings.rulesTitle') }}</h3>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.singlePunchCounts">
            {{ t('layout.salary.settings.single') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.salary.settings.singleHint')" />
            </span>
          </ElCheckbox>
        </div>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.missingMiddleCounts">
            {{ t('layout.salary.settings.missingMiddle') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.salary.settings.missingMiddleHint')" />
            </span>
          </ElCheckbox>
        </div>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.middleOnlyCounts">
            {{ t('layout.salary.settings.middleOnly') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.salary.settings.middleOnlyHint')" />
            </span>
          </ElCheckbox>
        </div>
        <div class="rule-item">
          <ElCheckbox v-model="draftSettings.lateStayCounts">
            {{ t('layout.salary.settings.lateStay') }}
            <span class="rule-tip" @click.stop.prevent>
              <NomiFieldTip :content="t('layout.salary.settings.lateStayHint')" />
            </span>
          </ElCheckbox>
        </div>
      </div>

      <div class="settings-section">
        <h3 class="settings-title">{{ t('layout.salary.settings.templateTitle') }}</h3>
        <p class="settings-hint">{{ t('layout.salary.settings.templateHint') }}</p>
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
            <ElButton :loading="templateUploading">{{ t('layout.salary.settings.upload') }}</ElButton>
          </ElUpload>
          <span class="settings-hint">{{ t('layout.salary.settings.formats') }}</span>
        </div>

        <div class="template-pick">
          <span class="template-pick-label">{{ t('layout.salary.settings.templateUse') }}</span>
          <ElSelect v-model="draftTemplateId" class="template-select">
            <ElOption :label="t('layout.salary.settings.templateSystem')" :value="0" />
            <ElOption v-for="item in templates" :key="item.id" :label="item.name" :value="item.id" />
          </ElSelect>
        </div>

        <ul v-if="templates.length" class="template-list">
          <li v-for="item in templates" :key="item.id" class="template-item">
            <span class="template-name" :title="item.fileName">{{ item.name }}</span>
            <em class="template-meta">
              {{ formatSize(item.size) }} · {{ item.creatorName || '—' }}
            </em>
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
        <ElButton @click="resetSettings">{{ t('layout.salary.settings.reset') }}</ElButton>
        <ElButton @click="settingsVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" @click="saveSettings">{{ t('auth.common.save') }}</ElButton>
      </template>
    </ElDrawer>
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

.muted-cell {
  display: block;
  color: var(--fg-muted);
  font-size: 11px;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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

.settings-section + .settings-section {
  margin-top: 24px;
  padding-top: 20px;
  border-top: 1px solid var(--nomi-border);
}

.settings-title {
  margin: 0 0 12px;
  font-size: 14px;
  font-weight: 600;
}

.settings-hint {
  margin: 6px 0 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
}

.time-rule-head,
.time-rule-row {
  display: grid;
  grid-template-columns: 80px 116px minmax(0, 1fr) minmax(0, 1fr);
  align-items: center;
  column-gap: 10px;
  row-gap: 10px;
}

.time-rule-head {
  margin-bottom: 8px;
  color: var(--fg-muted);
  font-size: 12px;
}

.time-rule-row + .time-rule-row {
  margin-top: 10px;
}

.time-rule-label {
  font-size: 13px;
  white-space: nowrap;
}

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

.time-unit {
  color: var(--fg-muted);
  font-size: 12px;
  white-space: nowrap;
}

.rule-item + .rule-item {
  margin-top: 12px;
}

/* 勾选框后面的说明图标：点击断在图标上，避免顺手把勾选框点反。 */
.rule-tip {
  display: inline-flex;
  margin-left: 4px;
  vertical-align: middle;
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

.template-remove {
  flex: none;
}

@media (max-width: 640px) {
  /* 窄屏放不下四列：表头收起，每行竖着排，标签在数字上面。 */
  .time-rule-head {
    display: none;
  }

  .time-rule-row {
    grid-template-columns: 1fr;
  }

  .time-rule-label {
    font-weight: 500;
  }
}
</style>
