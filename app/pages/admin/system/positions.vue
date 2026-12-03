<script setup lang="ts">
/**
 * 职位管理：左「项目树」/ 右「该项目下的职位」的主从版面。
 *
 * 与项目管理同源：职位挂在项目（department）下，一个项目一份职位清单，
 * 同一项目内名称唯一。区别在于**范围的方向**：
 *
 *   · 项目管理页只把「我的项目 + 下级」发下来，父级直接不出现；
 *   · 这里为了让「石家庄炼化-架设队 的管理员」看得见自己在谁下面，
 *     服务端把祖先项目也带回来了，但标成 `inScope=false`：
 *     只显示层级、不能选、不能建/改/删。写成可选再靠接口拒绝，
 *     会让人以为「点了没反应」，不如一开始就置灰。
 *
 * 树仍然是前端拼的（接口只给扁平表）：排序、展开、筛选都是前端状态。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import {
  ElButton,
  ElDialog,
  ElForm,
  ElFormItem,
  ElInput,
  ElInputNumber,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElSelect,
  ElSwitch,
  ElTable,
  ElTableColumn,
  ElTree,
  type FormInstance,
  type FormRules,
} from 'element-plus';
import { useFillTable } from '../../../composables/useFillTable';
import { useMobileLayout } from '../../../composables/useMobileLayout';
import { usePermission } from '../../../composables/usePermission';
import NomiFieldTip from '../../../components/layout/NomiFieldTip.vue';
import { usePermissionStore } from '../../../stores/permission';
import {
  addPosition,
  deletePosition,
  editPosition,
  fetchPositionDepartments,
  fetchPositions,
  type PositionPayload,
} from '../../../services/permission';
import type {
  PositionDepartmentItem,
  PositionDepartmentNode,
  PositionItem,
} from '../../../types/permission';
import { formatDateTime } from '../../../utils/format';

definePageMeta({ layout: 'admin', pageFill: true });
defineOptions({ name: 'NomiAdminPositions' });

const { t } = useI18n();
const { auth } = usePermission();
const permissionStore = usePermissionStore();
const { wrapRef: tableWrap, tableHeight } = useFillTable();
const { isMobile, isNarrow } = useMobileLayout();
useHead({ title: computed(() => t('auth.position.title')) });

const loadingTree = ref(false);
const loadingList = ref(false);
const departments = ref<PositionDepartmentItem[]>([]);
const positions = ref<PositionItem[]>([]);

const deptKeyword = ref('');
const selectedId = ref(0);
const treeRef = ref<InstanceType<typeof ElTree>>();

const dialogVisible = ref(false);
const submitting = ref(false);
const editingId = ref<number | null>(null);
const formRef = ref<FormInstance>();
const form = reactive<PositionPayload>({
  name: '',
  departmentId: 0,
  weigh: 0,
  status: 1,
});

const rules = computed<FormRules>(() => ({
  name: [{ required: true, message: t('auth.position.name'), trigger: 'blur' }],
}));

const isScoped = computed(() => !permissionStore.isSuper);

/** 扁平表 → 树。父级不在表里的节点按顶级处理，脏数据也不会让整棵树消失。 */
function buildTree(rows: readonly PositionDepartmentItem[]): PositionDepartmentNode[] {
  const nodes = new Map<number, PositionDepartmentNode>();
  for (const row of rows) nodes.set(row.id, { ...row, children: [] });

  const roots: PositionDepartmentNode[] = [];
  for (const row of rows) {
    const node = nodes.get(row.id);
    if (!node) continue;
    const parent = nodes.get(row.pid);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const sort = (items: PositionDepartmentNode[]): void => {
    items.sort((a, b) => b.weigh - a.weigh || a.id - b.id);
    for (const item of items) sort(item.children);
  };
  sort(roots);
  return roots;
}

const tree = computed(() => buildTree(departments.value));

/** 祖先节点在树上「可见但不可点」：ElTree 的 disabled 走 props.disabled。 */
const treeProps = { label: 'name', children: 'children', disabled: 'locked' };

/** 给模板用的树数据：祖先节点补一个 locked 标记，交给 ElTree 置灰。 */
const treeData = computed(() => {
  type TreeNode = PositionDepartmentNode & { locked: boolean };
  const mark = (nodes: PositionDepartmentNode[]): TreeNode[] =>
    nodes.map((node) => ({
      ...node,
      locked: !node.inScope,
      children: mark(node.children),
    }));
  return mark(tree.value);
});

const selected = computed(() => departments.value.find((item) => item.id === selectedId.value));
const canMaintain = computed(() => selected.value?.inScope === true);
const total = computed(() => positions.value.length);

/** 弹窗里的项目下拉：只列自己范围内、按树的前序排（父在子前，读起来像层级）。 */
const departmentOptions = computed(() => {
  const options: Array<{ id: number; label: string }> = [];
  const walk = (nodes: PositionDepartmentNode[], prefix: string[]): void => {
    for (const node of nodes) {
      const path = [...prefix, node.name];
      if (node.inScope) options.push({ id: node.id, label: path.join(' / ') });
      walk(node.children, path);
    }
  };
  walk(tree.value, []);
  return options;
});

const emptyText = computed(() =>
  selectedId.value ? t('auth.position.empty') : t('auth.position.emptySelect'),
);

const summary = computed(() => {
  if (!selectedId.value) return t('auth.position.emptySelect');
  return `${selected.value?.name ?? ''} · ${t('auth.position.listSummary', { count: total.value })}`;
});

function firstInScope(nodes: readonly PositionDepartmentNode[]): number {
  for (const node of nodes) {
    if (node.inScope) return node.id;
    const child = firstInScope(node.children);
    if (child) return child;
  }
  return 0;
}

function filterDept(value: string, data: unknown): boolean {
  const keyword = value.trim().toLowerCase();
  if (!keyword) return true;
  const match = (node: PositionDepartmentNode): boolean =>
    node.name.toLowerCase().includes(keyword) || node.children.some(match);
  return match(data as PositionDepartmentNode);
}

watch(deptKeyword, (value) => treeRef.value?.filter(value.trim()));

async function loadPositions(): Promise<void> {
  if (!selectedId.value) {
    positions.value = [];
    return;
  }
  loadingList.value = true;
  try {
    const result = await fetchPositions(selectedId.value);
    positions.value = result.list;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loadingList.value = false;
  }
}

async function loadTree(): Promise<void> {
  loadingTree.value = true;
  try {
    const result = await fetchPositionDepartments();
    departments.value = result.list;
    const stillThere = result.list.some(
      (item) => item.id === selectedId.value && item.inScope,
    );
    if (!stillThere) selectedId.value = firstInScope(tree.value);
    await nextTick();
    if (selectedId.value) treeRef.value?.setCurrentKey(selectedId.value);
    await loadPositions();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loadingTree.value = false;
  }
}

function onSelect(data: PositionDepartmentNode): void {
  if (!data.inScope) return;
  selectedId.value = data.id;
  void loadPositions();
}

function openCreate(): void {
  if (!canMaintain.value) {
    ElMessage.warning(t('auth.position.scopeLocked'));
    return;
  }
  editingId.value = null;
  Object.assign(form, { name: '', departmentId: selectedId.value, weigh: 0, status: 1 });
  dialogVisible.value = true;
  void nextTick(() => formRef.value?.clearValidate());
}

function openEdit(raw: unknown): void {
  const row = raw as PositionItem;
  editingId.value = row.id;
  Object.assign(form, {
    name: row.name,
    departmentId: row.departmentId,
    weigh: row.weigh,
    status: row.status,
  });
  dialogVisible.value = true;
  void nextTick(() => formRef.value?.clearValidate());
}

async function submit(): Promise<void> {
  if (!formRef.value) return;
  const valid = await formRef.value.validate().catch(() => false);
  if (!valid) return;

  submitting.value = true;
  try {
    if (editingId.value) await editPosition({ ...form, id: editingId.value });
    else await addPosition({ ...form });
    ElMessage.success(t('auth.common.success'));
    dialogVisible.value = false;
    // 职位可能被建/改到别的项目下：跟着切过去，否则刚保存的那行会「消失」。
    selectedId.value = form.departmentId;
    await loadTree();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    submitting.value = false;
  }
}

/** 启停用走编辑接口，只改 status：名称、所属项目、排序保持原样。 */
async function toggleStatus(raw: unknown, enable: boolean): Promise<void> {
  const row = raw as PositionItem;
  try {
    await editPosition({
      id: row.id,
      name: row.name,
      departmentId: row.departmentId,
      weigh: row.weigh,
      status: enable ? 1 : 0,
    });
    ElMessage.success(t('auth.common.success'));
    await loadPositions();
  } catch (error) {
    ElMessage.error((error as Error).message);
    await loadPositions();
  }
}

async function remove(raw: unknown): Promise<void> {
  const row = raw as PositionItem;
  const confirmed = await ElMessageBox.confirm(
    `${t('auth.common.confirmDelete')}\n${row.name}`,
    t('auth.position.title'),
    {
      type: 'warning',
      confirmButtonText: t('auth.action.delete'),
      cancelButtonText: t('auth.common.cancel'),
    },
  ).catch(() => false);
  if (!confirmed) return;

  try {
    await deletePosition(row.id);
    ElMessage.success(t('auth.common.success'));
    await loadTree();
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

onMounted(loadTree);
</script>

<template>
  <div class="page-fill positions-page">
    <div class="positions-layout">
      <!-- 左侧：项目树。祖先项目置灰只作层级提示，树自己滚。 -->
      <aside class="dept-panel">
        <ElInput
          v-model="deptKeyword"
          class="dept-search"
          :placeholder="t('auth.dept.keyword')"
          clearable
        />
        <p v-if="isScoped" class="scope-hint">{{ t('auth.position.scopeHint') }}</p>
        <div class="dept-tree">
          <ElTree
            ref="treeRef"
            v-loading="loadingTree"
            :data="treeData"
            :props="treeProps"
            node-key="id"
            :current-node-key="selectedId"
            :filter-node-method="filterDept"
            default-expand-all
            highlight-current
            :expand-on-click-node="false"
            @node-click="onSelect"
          >
            <template #default="{ data }">
              <span class="dept-node">
                <span class="dept-node__label">{{ data.name }}</span>
                <span v-if="data.locked" class="dept-node__tag">
                  {{ t('auth.position.ancestor') }}
                </span>
                <span v-else-if="data.positionCount" class="dept-node__count">
                  {{ data.positionCount }}
                </span>
              </span>
            </template>
          </ElTree>
        </div>
      </aside>

      <section class="page-content">
        <div class="nomi-page-toolbar">
          <span class="summary">{{ summary }}</span>
          <ElButton
            v-if="auth('add')"
            type="primary"
            class="toolbar-add"
            :disabled="!canMaintain"
            :title="canMaintain ? undefined : t('auth.position.scopeLocked')"
            @click="openCreate"
          >
            {{ t('auth.position.add') }}
          </ElButton>
        </div>

        <div ref="tableWrap" class="nomi-table-fill">
          <ElTable
            v-loading="loadingList"
            :height="tableHeight"
            :data="positions"
            row-key="id"
            border
            :empty-text="emptyText"
          >
            <ElTableColumn :label="t('auth.position.name')" :min-width="isMobile ? 150 : 200">
              <template #default="{ row }">
                <span class="position-name">{{ row.name }}</span>
              </template>
            </ElTableColumn>
            <ElTableColumn
              v-if="!isMobile"
              prop="weigh"
              :label="t('auth.position.weigh')"
              width="110"
            />
            <ElTableColumn :label="t('auth.common.status')" :width="isNarrow ? 84 : 100">
              <template #default="{ row }">
                <ElSwitch
                  :model-value="row.status === 1"
                  size="small"
                  width="58"
                  inline-prompt
                  :active-text="t('auth.user.enableShort')"
                  :inactive-text="t('auth.user.disableShort')"
                  style="--el-switch-off-color: var(--el-color-danger)"
                  :disabled="!auth('edit') || !canMaintain"
                  @change="(value: string | number | boolean) => toggleStatus(row, Boolean(value))"
                />
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isNarrow" :label="t('auth.position.updateTime')" width="180">
              <template #default="{ row }">
                <span class="muted">{{ formatDateTime(row.updateTime) }}</span>
              </template>
            </ElTableColumn>
            <ElTableColumn
              :label="t('auth.common.actions')"
              :width="isNarrow ? 130 : 160"
              :fixed="isMobile ? false : 'right'"
            >
              <template #default="{ row }">
                <ElButton v-if="auth('edit')" link type="primary" @click="openEdit(row)">
                  {{ t('auth.action.edit') }}
                </ElButton>
                <ElButton v-if="auth('del')" link type="danger" @click="remove(row)">
                  {{ t('auth.action.delete') }}
                </ElButton>
              </template>
            </ElTableColumn>
          </ElTable>
        </div>
      </section>
    </div>

    <ElDialog
      v-model="dialogVisible"
      :title="editingId ? t('auth.position.edit') : t('auth.position.add')"
      width="520px"
      destroy-on-close
    >
      <ElForm ref="formRef" :model="form" :rules="rules" class="tip-form" label-width="96px">
        <ElFormItem :label="t('auth.position.name')" prop="name">
          <ElInput v-model="form.name" maxlength="50" show-word-limit />
        </ElFormItem>
        <ElFormItem :label="t('auth.position.department')">
          <ElSelect v-model="form.departmentId" class="full">
            <ElOption
              v-for="option in departmentOptions"
              :key="option.id"
              :label="option.label"
              :value="option.id"
            />
          </ElSelect>
        </ElFormItem>
        <ElFormItem>
          <template #label>
            <span class="form-label">
              {{ t('auth.position.weigh') }}
              <NomiFieldTip :content="t('auth.position.weighHint')" />
            </span>
          </template>
          <ElInputNumber v-model="form.weigh" :min="0" :max="9999" controls-position="right" />
        </ElFormItem>
        <ElFormItem>
          <template #label>
            <span class="form-label">
              {{ t('auth.common.status') }}
              <NomiFieldTip :content="t('auth.position.statusHint')" />
            </span>
          </template>
          <ElSwitch
            v-model="form.status"
            :active-value="1"
            :inactive-value="0"
            inline-prompt
            :active-text="t('auth.user.enableShort')"
            :inactive-text="t('auth.user.disableShort')"
            style="--el-switch-off-color: var(--el-color-danger)"
          />
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton @click="dialogVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="submitting" @click="submit">
          {{ t('auth.common.save') }}
        </ElButton>
      </template>
    </ElDialog>
  </div>
</template>

<style scoped>
/* 左右两栏：左树定宽，右侧列表吃掉剩余宽度。整页不滚，树和表格各自滚。 */
.positions-layout {
  display: flex;
  flex: 1;
  min-height: 0;
  gap: 14px;
}

.dept-panel {
  display: flex;
  width: 236px;
  flex: 0 0 236px;
  min-height: 0;
  flex-direction: column;
  padding: 14px;
  background: var(--nomi-card);
  border: 1px solid var(--nomi-border);
  border-radius: calc(var(--nomi-radius) / 2 + 2px);
  box-shadow: var(--nomi-shadow);
}

.dept-search {
  margin-bottom: 10px;
}

.scope-hint {
  margin: -2px 0 10px;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
}

.dept-tree {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.dept-node {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  overflow: hidden;
}

.dept-node__label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dept-node__count {
  flex-shrink: 0;
  color: var(--fg-muted);
  font-size: 11px;
}

/* 祖先项目：置灰 + 「上级」小标，提示这里只是层级参考，不能维护职位。 */
.dept-node__tag {
  flex-shrink: 0;
  padding: 0 4px;
  color: var(--fg-muted);
  font-size: 10px;
  line-height: 14px;
  border: 1px solid var(--nomi-border);
  border-radius: 3px;
}

.positions-layout .page-content {
  min-width: 0;
  flex: 1;
}

.summary {
  color: var(--fg-muted);
  font-size: 12px;
}

.toolbar-add {
  margin-left: auto;
}

.position-name {
  font-weight: 500;
}

.muted {
  color: var(--fg-muted);
}

@media (max-width: 980px) {
  .positions-layout {
    flex-direction: column;
  }

  .dept-panel {
    width: 100%;
    flex: 0 0 auto;
    max-height: 220px;
  }
}

@media (max-width: 640px) {
  .toolbar-add {
    margin-left: 0;
  }
}
</style>
