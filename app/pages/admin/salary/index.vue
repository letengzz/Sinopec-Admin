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
  ElDatePicker,
  ElInput,
  ElMessage,
  ElOption,
  ElPagination,
  ElSelect,
  ElTable,
  ElTableColumn,
  ElTag,
} from 'element-plus';
import NomiIcon from '../../../components/layout/NomiIcon.vue';
import { useFillTable } from '../../../composables/useFillTable';
import { exportSalaries, fetchSalaries, fetchSalaryProjects } from '../../../services/salary';
import type { DepartmentItem } from '../../../types/permission';
import type { SalaryItem, SalaryState } from '../../../types/salary';
import { saveBase64File } from '../../../utils/download';
import {
  ATTENDANCE_SETTINGS_KEY,
  createDefaultSettings,
  normalizeSettings,
  type AttendanceSettings,
} from '../../../utils/attendance-settings';

definePageMeta({ layout: 'admin', keepalive: true, pageFill: true });
defineOptions({ name: 'NomiAdminSalary' });

const { t } = useI18n();
const { wrapRef: tableWrap, tableHeight } = useFillTable();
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

function openSettings(): void {
  ElMessage.info(t('layout.salary.settingsTodo'));
}

onMounted(() => {
  void loadProjects();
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
</style>
