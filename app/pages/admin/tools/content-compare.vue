<script setup lang="ts">
/**
 * 工具箱 → 内容对比：把两侧文本按同一种分隔符拆成条目，再按集合口径分类。
 *
 * 纯逻辑在 utils/content-compare.ts（有单测），这里只管输入、触发和展示：
 * 点「开始对比」时对当前文本拍一次快照，之后继续编辑输入框不会偷偷改结果，
 * 要让结果跟上就得再点一次。
 */
import { computed, ref } from 'vue';
import { ElButton, ElInput, ElMessage, ElRadioButton, ElRadioGroup } from 'element-plus';
import NomiIcon from '../../../components/layout/NomiIcon.vue';
import {
  compareContent,
  type CompareDelimiter,
  type ContentCompareResult,
} from '../../../utils/content-compare';

definePageMeta({ layout: 'admin', keepalive: true });
defineOptions({ name: 'NomiAdminToolsContentCompare' });

const { t } = useI18n();
useHead({ title: computed(() => t('layout.menu.contentCompare')) });

const delimiterOptions = [
  { value: 'comma', labelKey: 'layout.contentCompare.comma' },
  { value: 'newline', labelKey: 'layout.contentCompare.newline' },
  { value: 'custom', labelKey: 'layout.contentCompare.custom' },
] as const;

const mode = ref<CompareDelimiter>('comma');
const custom = ref('');
const leftText = ref('');
const rightText = ref('');
const result = ref<ContentCompareResult | null>(null);

const groups = computed(() => {
  const current = result.value;
  if (!current) return [];
  return [
    { key: 'common', labelKey: 'layout.contentCompare.commonLabel', items: current.common },
    { key: 'leftOnly', labelKey: 'layout.contentCompare.leftOnlyLabel', items: current.leftOnly },
    { key: 'rightOnly', labelKey: 'layout.contentCompare.rightOnlyLabel', items: current.rightOnly },
  ];
});

function runCompare(): void {
  if (mode.value === 'custom' && !custom.value) {
    ElMessage.warning(t('layout.contentCompare.customRequired'));
    return;
  }
  result.value = compareContent(leftText.value, rightText.value, mode.value, custom.value);
}

function clearAll(): void {
  leftText.value = '';
  rightText.value = '';
  result.value = null;
}
</script>

<template>
  <div class="content-compare">
    <section class="page-content compare-settings">
      <div class="nomi-page-toolbar">
        <span class="compare-label">{{ t('layout.contentCompare.delimiter') }}</span>
        <ElRadioGroup v-model="mode">
          <ElRadioButton
            v-for="option in delimiterOptions"
            :key="option.value"
            :value="option.value"
          >
            {{ t(option.labelKey) }}
          </ElRadioButton>
        </ElRadioGroup>
        <ElInput
          v-if="mode === 'custom'"
          v-model="custom"
          class="compare-custom"
          :placeholder="t('layout.contentCompare.customPlaceholder')"
          clearable
        />
        <ElButton type="primary" @click="runCompare">
          <NomiIcon name="compare" :size="15" />
          {{ t('layout.contentCompare.compare') }}
        </ElButton>
        <ElButton @click="clearAll">
          <NomiIcon name="reset" :size="15" />
          {{ t('layout.contentCompare.clear') }}
        </ElButton>
        <span class="compare-hint">{{ t('layout.contentCompare.hint') }}</span>
      </div>
    </section>

    <div class="compare-inputs">
      <section class="page-content compare-card">
        <div class="nomi-panel-head">
          <h2>{{ t('layout.contentCompare.left') }}</h2>
        </div>
        <ElInput
          v-model="leftText"
          class="compare-textarea"
          type="textarea"
          :rows="16"
          :placeholder="t('layout.contentCompare.leftPlaceholder')"
        />
      </section>
      <section class="page-content compare-card">
        <div class="nomi-panel-head">
          <h2>{{ t('layout.contentCompare.right') }}</h2>
        </div>
        <ElInput
          v-model="rightText"
          class="compare-textarea"
          type="textarea"
          :rows="16"
          :placeholder="t('layout.contentCompare.rightPlaceholder')"
        />
      </section>
    </div>

    <section class="page-content compare-result">
      <div class="nomi-panel-head">
        <h2>{{ t('layout.contentCompare.result') }}</h2>
      </div>
      <template v-if="result">
        <div class="compare-result-grid">
          <div v-for="group in groups" :key="group.key" class="compare-group">
            <div class="compare-group-head">
              {{ t(group.labelKey) }}{{ group.items.length }} {{ t('layout.contentCompare.itemUnit') }}
            </div>
            <ol v-if="group.items.length" class="compare-items">
              <li v-for="(item, index) in group.items" :key="item" class="compare-item">
                <span class="compare-index">{{ index + 1 }}</span>
                <span class="compare-value">{{ item }}</span>
              </li>
            </ol>
            <div v-else class="compare-empty">{{ t('layout.contentCompare.emptyGroup') }}</div>
          </div>
        </div>
      </template>
      <div v-else class="compare-empty compare-empty--large">
        {{ t('layout.contentCompare.noResult') }}
      </div>
    </section>
  </div>
</template>

<style scoped>
.compare-settings {
  margin-bottom: 12px;
}

.compare-label {
  font-size: 13px;
  font-weight: 600;
}

.compare-custom {
  width: 220px;
}

.compare-hint {
  color: var(--fg-muted);
  font-size: 12px;
}

.compare-inputs {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.compare-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 12px;
}

.compare-textarea :deep(.el-textarea__inner) {
  min-height: 320px;
  resize: vertical;
}

.compare-result {
  margin-top: 12px;
}

.compare-result-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.compare-group {
  min-width: 0;
  padding: 12px;
  background: var(--nomi-hover);
  border: 1px solid var(--nomi-border);
  border-radius: 6px;
}

.compare-group-head {
  margin-bottom: 10px;
  font-size: 14px;
  font-weight: 600;
}

.compare-items {
  display: flex;
  max-height: 280px;
  margin: 0;
  padding: 0;
  overflow: auto;
  flex-direction: column;
  gap: 6px;
  list-style: none;
}

.compare-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 13px;
}

.compare-index {
  min-width: 20px;
  height: 20px;
  color: var(--fg-muted);
  font-size: 11px;
  line-height: 20px;
  text-align: center;
  background: var(--nomi-card);
  border-radius: 4px;
}

.compare-value {
  overflow-wrap: anywhere;
}

.compare-empty {
  color: var(--fg-muted);
  font-size: 13px;
}

.compare-empty--large {
  padding: 36px 0;
  text-align: center;
}

@media (max-width: 1100px) {
  .compare-result-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 900px) {
  .compare-inputs {
    grid-template-columns: 1fr;
  }

  .compare-custom {
    width: 100%;
  }
}
</style>
