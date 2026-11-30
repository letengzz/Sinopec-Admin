<script setup lang="ts">
import { computed, ref } from 'vue';
import NomiIcon from '../../../components/layout/NomiIcon.vue';

definePageMeta({ layout: 'admin', keepalive: true });
defineOptions({ name: 'NomiAdminSalary' });

const { t } = useI18n();
useHead({ title: computed(() => t('layout.menu.salary')) });

// 表格外观偏好来自 table store（docs/状态管理.md 第 6 章）。
const { tableClass } = useTableStyle();

const filters = ['all', 'pending', 'paid'] as const;
type Filter = (typeof filters)[number];
const active = ref<Filter>('all');

const stats = [
  { key: 'total', value: '¥128,600', icon: 'wallet' },
  { key: 'paid', value: '¥86,400', icon: 'check' },
  { key: 'pending', value: '¥42,200', icon: 'clock' },
  { key: 'average', value: '¥21,433', icon: 'trending' },
] as const;

const records = [
  { employee: 'layout.dashboard.demo.a', department: 'tech', month: '2026-11', base: '¥18,000', bonus: '¥3,200', deduction: '¥1,280', net: '¥19,920', status: 'paid' },
  { employee: 'layout.dashboard.demo.b', department: 'product', month: '2026-11', base: '¥16,000', bonus: '¥2,400', deduction: '¥1,120', net: '¥17,280', status: 'paid' },
  { employee: 'layout.dashboard.demo.c', department: 'tech', month: '2026-11', base: '¥20,000', bonus: '¥4,000', deduction: '¥1,600', net: '¥22,400', status: 'pending' },
  { employee: 'layout.dashboard.demo.d', department: 'market', month: '2026-11', base: '¥14,000', bonus: '¥1,800', deduction: '¥980', net: '¥14,820', status: 'paid' },
  { employee: 'layout.dashboard.demo.e', department: 'finance', month: '2026-11', base: '¥17,000', bonus: '¥2,600', deduction: '¥1,220', net: '¥18,380', status: 'pending' },
] as const;

type SalaryStatus = (typeof records)[number]['status'];

const visibleRecords = computed(() =>
  active.value === 'all' ? records : records.filter((record) => record.status === active.value),
);

function statusTag(status: SalaryStatus): string {
  return status === 'paid' ? 'nomi-tag--success' : 'nomi-tag--warn';
}
</script>

<template>
  <div>
    <div class="nomi-page-toolbar nomi-page-toolbar--end">
      <button type="button" class="nomi-btn"><NomiIcon name="refresh" :size="15" />{{ t('layout.salary.calculate') }}</button>
      <button type="button" class="nomi-btn nomi-btn--primary"><NomiIcon name="external" :size="15" />{{ t('layout.salary.export') }}</button>
    </div>

    <div class="nomi-grid nomi-grid--4">
      <div v-for="stat in stats" :key="stat.key" class="page-content nomi-stat">
        <div class="nomi-stat-top">
          <span class="nomi-stat-label">{{ t(`layout.salary.stats.${stat.key}`) }}</span>
          <span class="nomi-stat-icon"><NomiIcon :name="stat.icon" :size="19" /></span>
        </div>
        <strong class="nomi-stat-value">{{ stat.value }}</strong>
      </div>
    </div>

    <section class="page-content salary-content">
      <div class="nomi-panel-head">
        <h2>{{ t('layout.menu.salary') }}</h2>
        <span>{{ t('layout.salary.period') }}</span>
      </div>

      <div class="salary-filters">
        <button
          v-for="filter in filters"
          :key="filter"
          type="button"
          class="salary-filter"
          :class="{ 'is-active': active === filter }"
          @click="active = filter"
        >
          {{ t(`layout.salary.filters.${filter}`) }}
        </button>
      </div>

      <div class="nomi-table-wrap">
        <table class="nomi-table" :class="tableClass">
          <thead>
            <tr>
              <th>{{ t('layout.salary.table.employee') }}</th>
              <th>{{ t('layout.salary.table.department') }}</th>
              <th>{{ t('layout.salary.table.month') }}</th>
              <th>{{ t('layout.salary.table.base') }}</th>
              <th>{{ t('layout.salary.table.bonus') }}</th>
              <th>{{ t('layout.salary.table.deduction') }}</th>
              <th>{{ t('layout.salary.table.net') }}</th>
              <th>{{ t('layout.salary.table.status') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="record in visibleRecords" :key="`${record.employee}-${record.month}`">
              <td>{{ t(record.employee) }}</td>
              <td>{{ t(`layout.salary.departments.${record.department}`) }}</td>
              <td>{{ record.month }}</td>
              <td>{{ record.base }}</td>
              <td>{{ record.bonus }}</td>
              <td>{{ record.deduction }}</td>
              <td><strong>{{ record.net }}</strong></td>
              <td>
                <span class="nomi-tag" :class="statusTag(record.status)">
                  {{ t(`layout.salary.filters.${record.status}`) }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="visibleRecords.length === 0" class="nomi-empty">{{ t('layout.search.empty') }}</p>
    </section>
  </div>
</template>

<style scoped>
.salary-content {
  margin-top: 16px;
}

.salary-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 16px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--nomi-border);
}

.salary-filter {
  padding: 6px 12px;
  color: var(--fg-muted);
  background: var(--bg-subtle);
  border: 1px solid transparent;
  border-radius: 999px;
  font-size: 12px;
  cursor: pointer;
}

.salary-filter:hover,
.salary-filter.is-active {
  color: var(--el-color-primary);
  background: var(--nomi-hover);
  border-color: color-mix(in srgb, var(--el-color-primary) 28%, transparent);
}
</style>
