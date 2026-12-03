<script setup lang="ts">
/**
 * 用户管理：左侧项目树 + 右侧账号列表。
 *
 * 四条边界，代码里都能找到对应实现：
 *   1. 账号 = 多个项目 + 一组角色，没有「类型」。谁能看什么只由角色决定；
 *   2. 「能不能动这一行」由服务端算（`operable`），前端照抄 —— 同级不能管同级，
 *      超管只有超管能动，自己不能删自己/停用自己；
 *   3. 重置密码、停用、删除都会让该账号的 token 立即失效（服务端做），前端只提示；
 *   4. 左树的节点只是**筛选条件**：可见范围由服务端按登录账号的
 *      「本项目 + 子项目」强制裁剪（超管不限），前端传什么都不能越界；
 *      非超管时根节点文案与项目列表都同步成自己的范围。
 *
 * 列表是服务端分页 + 服务端搜索：数据量一旦上千，前端过滤会先卡在「拉全量」上。
 * 表格用**固定列**：序号 / 昵称 / 操作钉在两侧，中间几列横向滚动 ——
 * 字段多到一屏放不下时，把人认出来的那几列必须一直在视野里。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import {
  ElButton,
  ElDatePicker,
  ElDialog,
  ElDrawer,
  ElDropdown,
  ElDropdownItem,
  ElDropdownMenu,
  ElForm,
  ElFormItem,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElOptionGroup,
  ElPagination,
  ElRadioButton,
  ElRadioGroup,
  ElSelect,
  ElSwitch,
  ElTable,
  ElTableColumn,
  ElTag,
  ElTree,
  ElUpload,
  type FormInstance,
  type FormRules,
  type UploadFile,
} from 'element-plus';
import NomiFieldTip from '../../../components/layout/NomiFieldTip.vue';
import NomiSpinner from '../../../components/layout/NomiSpinner.vue';
import { useFillTable } from '../../../composables/useFillTable';
import { useMobileLayout } from '../../../composables/useMobileLayout';
import { usePermission } from '../../../composables/usePermission';
import { usePermissionStore } from '../../../stores/permission';
import {
  addUser,
  assignUserDepartments,
  assignUserRoles,
  batchAssignUserDepartments,
  batchAssignUserRoles,
  deleteUsers,
  editUser,
  exportUsers,
  fetchAssignableRoles,
  fetchDepartments,
  fetchLogs,
  fetchPositionOptions,
  fetchUserBankInfo,
  fetchUserImportTemplate,
  fetchUsers,
  importUsers,
  resetUserPassword,
  setUsersStatus,
  type AssignMode,
  type UserBankInfo,
  type UserPayload,
} from '../../../services/permission';
import type {
  AdminLogItem,
  DepartmentItem,
  DepartmentNode,
  PositionItem,
  UserImportOutcome,
  UserImportPreview,
  UserImportPreviewRow,
  UserImportStrategies,
  UserItem,
} from '../../../types/permission';
import { formatDateTime } from '../../../utils/format';
import { saveBase64File } from '../../../utils/download';

// pageFill：内容区铺满一屏，滚动只发生在表格内部（见 NomiPageContent 与 layout.scss）。
definePageMeta({ layout: 'admin', pageFill: true });
defineOptions({ name: 'NomiAdminUsers' });

const { t } = useI18n();
const { auth } = usePermission();
const permissionStore = usePermissionStore();
const { wrapRef: tableWrap, tableHeight } = useFillTable();
// 窄屏收起次要列、取消钉列：几列固定列加起来比手机屏还宽，中间什么也看不见。
const { isMobile, isNarrow } = useMobileLayout();
useHead({ title: computed(() => t('auth.user.title')) });

const loading = ref(false);
const list = ref<UserItem[]>([]);
const total = ref(0);
const page = ref(1);
const limit = ref(10);
const keyword = ref('');
const status = ref<'' | 'enable' | 'disable'>('');
const gender = ref<'' | 'unknown' | 'male' | 'female'>('');
/** 角色筛选：0 = 不限。服务端本来就支持 roleId，这里只是把它露到界面上。 */
const roleFilter = ref(0);
/** 全库账号总数（不带任何筛选）：项目树根节点专用，不随筛选变化。 */
const allTotal = ref(0);
const selection = ref<UserItem[]>([]);

/** 左侧树：全部项目（id 0）作为根，下面挂真实的组织树。 */
const departments = ref<DepartmentItem[]>([]);
const deptKeyword = ref('');
const departmentId = ref(0);
const deptTreeRef = ref<InstanceType<typeof ElTree>>();

const roleOptions = ref<Array<{ id: number; name: string }>>([]);

/**
 * 职位下拉的候选项：所选项目下的**启用**职位，一次取回，按项目分组渲染。
 *
 * 职位是选填文本，不是外键 —— 老账号里那些自由填写的职位（「施工队长」之类）
 * 在字典里没有对应项，所以模板里还留了一组「原值」，编辑时不会把人家原来的字弄丢。
 */
const positionOptions = ref<PositionItem[]>([]);
const positionLoading = ref(false);
/** 请求序号：连续改项目时只认最后一次的回包，避免选项错位。 */
let positionToken = 0;

const dialogVisible = ref(false);
const submitting = ref(false);
const editingId = ref<number | null>(null);
/** 正在编辑的是不是自己：自己的状态不能改，服务端也会再拦一次。 */
const editingSelf = ref(false);
const formRef = ref<FormInstance>();

const form = reactive({
  username: '',
  password: '',
  nickname: '',
  position: '',
  /** 工资：null = 未填写（清空后提交 null，服务端写 NULL） */
  attendanceSalary: null as number | null,
  actualSalary: null as number | null,
  /** 离职日期 YYYY-MM-DD；空串 = 在职 */
  resignDate: '',
  bankName: '',
  bankAccount: '',
  bankCode: '',
  email: '',
  mobile: '',
  idCard: '',
  motto: '',
  gender: 'unknown' as 'unknown' | 'male' | 'female',
  status: 'enable',
  departmentIds: [] as number[],
  roles: [] as number[],
});

/**
 * 职位下拉的分组：按已选项目的顺序，每组只放该项目的职位。
 *
 * 职位挂在项目下（`position.department_id`），所以「先选项目、再选职位」
 * 才是对的顺序：架设队的人不会在下拉里看到别的项目的岗位。
 */
interface PositionGroup {
  key: string;
  label: string;
  items: Array<{ key: string; name: string }>;
}

const positionGroups = computed<PositionGroup[]>(() => {
  const nameOf = new Map(departments.value.map((dept) => [dept.id, dept.name]));
  const groups: PositionGroup[] = [];
  for (const id of form.departmentIds) {
    const items = positionOptions.value
      .filter((item) => item.departmentId === id)
      .map((item) => ({ key: `p-${item.id}`, name: item.name }));
    if (items.length === 0) continue;
    groups.push({ key: `d-${id}`, label: nameOf.get(id) ?? '', items });
  }
  // 当前值不在候选里（历史上的自由文本、职位被停用、或刚换了项目）：单独放一组。
  // 不这么做的话，一打开编辑弹窗这个人的职位看起来就像被清空了。
  const names = new Set(positionOptions.value.map((item) => item.name));
  if (form.position && !names.has(form.position)) {
    groups.push({
      key: 'legacy',
      label: t('auth.user.positionLegacy'),
      items: [{ key: 'legacy-current', name: form.position }],
    });
  }
  return groups;
});

/**
 * 按当前所选项目加载职位。
 *
 * 用递增 token 而不是靠 await 顺序：用户连点项目时先发的请求可能后回来，
 * 不拦的话下拉里会混进上一个项目的职位。
 */
async function loadPositionOptions(): Promise<void> {
  const ids = [...form.departmentIds];
  const token = ++positionToken;
  if (ids.length === 0) {
    positionOptions.value = [];
    positionLoading.value = false;
    return;
  }
  positionLoading.value = true;
  try {
    const result = await fetchPositionOptions(ids);
    if (token !== positionToken) return;
    positionOptions.value = result.list;
  } catch (error) {
    if (token !== positionToken) return;
    positionOptions.value = [];
    // 职位是选填项，取不到不该把表单卡死：留空能保存，原来的文字也还在。
    ElMessage.warning((error as Error).message);
  } finally {
    if (token === positionToken) positionLoading.value = false;
  }
}

// 改项目 = 换一批职位。用 join 当 key：multiple 的 ElSelect 是原地 push/splice，
// 直接 watch 数组拿不到变化，watch 展开的新数组又会每帧都触发。
watch(
  () => form.departmentIds.join(','),
  () => void loadPositionOptions(),
);

/**
 * 银行信息默认脱敏：列表 / 详情只有 `**** **** **** 1234`。
 * 完整值只在「查看完整」和打开编辑弹窗时单条拉取，接口会记操作日志。
 */
const bankLoading = ref(false);
const bankLoaded = ref(false);
const bankLoadFailed = ref(false);
const bankRevealVisible = ref(false);
const bankRevealLoading = ref(false);
const bankRevealTarget = ref<UserItem | null>(null);
const bankRevealData = ref<UserBankInfo | null>(null);

/** 三个银行输入框共用的提示：加载中 / 拉取失败时告诉人「留空会保留原值」。 */
const bankPlaceholder = computed(() => {
  if (bankLoading.value) return t('auth.user.bankLoading');
  if (bankLoadFailed.value) return t('auth.user.bankKeepHint');
  return '';
});

const detailVisible = ref(false);
const detailTarget = ref<UserItem | null>(null);
const detailLogs = ref<AdminLogItem[]>([]);
const detailLoading = ref(false);

const assignVisible = ref(false);
const assignTarget = ref<UserItem | null>(null);
const assignRoles = ref<number[]>([]);
const assignSubmitting = ref(false);

/** 分配项目：与分配角色一样，走编辑接口但只改项目归属（可多选）。 */
const deptAssignVisible = ref(false);
const deptAssignTarget = ref<UserItem | null>(null);
const deptAssignIds = ref<number[]>([]);
const deptAssignSubmitting = ref(false);

const passwordVisible = ref(false);
const passwordSubmitting = ref(false);
const passwordTarget = ref<UserItem | null>(null);
const passwordFormRef = ref<FormInstance>();
const passwordForm = reactive({ password: '' });

// --- 导入 / 导出 -------------------------------------------------------------

/*
 * 导入的交互顺序：上传 → 解析出预览 → 设策略 → 开始导入。
 *
 * 「解析」和「导入」都往服务端传同一个 File：预览里的结论只是给人看的，
 * 真正决定写不写的是提交那一刻服务端重新解析出来的结果。
 */
const importVisible = ref(false);
const importFileName = ref('');
const importFile = ref<File | null>(null);
const importParsing = ref(false);
const importSubmitting = ref(false);
const importPreview = ref<UserImportPreview | null>(null);
const importOutcome = ref<UserImportOutcome | null>(null);
/** 老模板里存在、但不再生效的列（密码 / 角色 / 状态）。 */
const importIgnoredColumns = ref<string[]>([]);
/** 新建账号统一使用的初始口令，导入后要告知这批人。 */
const importDefaultPassword = ref('');
/** 结果块在预览表下面，抽屉里通常已经滚到看不见了 —— 出结果后主动滚过去。 */
const importResultRef = ref<HTMLElement | null>(null);
const exporting = ref(false);

const importStrategies = reactive<UserImportStrategies>({
  onUsername: 'skip',
  onEmail: 'skip',
  onMobile: 'skip',
});

/** 预览行的五种结论：新增 / 修改 / 跳过 / 触发停止导入 / 数据异常。 */
type ImportAction = 'create' | 'update' | 'skip' | 'abort' | 'error';

const ACTION_TAG: Record<ImportAction, { type: 'success' | 'primary' | 'info' | 'warning' | 'danger'; label: string }> = {
  create: { type: 'success', label: 'auth.user.actionCreate' },
  update: { type: 'primary', label: 'auth.user.actionUpdate' },
  skip: { type: 'info', label: 'auth.user.actionSkip' },
  abort: { type: 'warning', label: 'auth.user.actionAbort' },
  error: { type: 'danger', label: 'auth.user.actionError' },
};

/**
 * 预览里每行的结论：由冲突标记 + 当前策略算出来，改策略立刻跟着变。
 * 入参收 unknown 是因为 el-table 的用户列插槽类型是 DefaultRow，出口处统一收窄。
 */
function rowAction(raw: unknown): ImportAction {
  const row = raw as UserImportPreviewRow;
  if (row.errors.length > 0) return 'error';
  if (row.conflicts.email && importStrategies.onEmail === 'abort') return 'abort';
  if (row.conflicts.mobile && importStrategies.onMobile === 'abort') return 'abort';
  if (row.conflicts.email || row.conflicts.mobile) return 'skip';
  if (row.conflicts.username) {
    if (importStrategies.onUsername === 'update') return 'update';
    if (importStrategies.onUsername === 'abort') return 'abort';
    return 'skip';
  }
  return 'create';
}

// 只要能做其中一件事，选择列就该出现：批量条里按节点各自显隐按钮。
const canBatch = computed(
  () => auth('del') || auth('status') || auth('assignRole') || auth('assignDept'),
);

/**
 * 首屏加载：列表还是空的、请求还在飞。
 *
 * 这时候右侧表格里只有表头、左侧树也只有根节点，整页看上去像一张白纸 ——
 * 表格自身的 v-loading 只覆盖表体，撑不起「页面还活着」这个信号，所以这段时间
 * 改成整页转圈。翻页/刷新时列表里已有数据，仍旧用表体自己的遮罩，避免闪一下全屏。
 */
const pageLoading = computed(() => loading.value && list.value.length === 0);

const dialogTitle = computed(() =>
  editingId.value ? t('auth.user.edit') : t('auth.user.add'),
);

/** 扁平项目 → 树。父级缺失的节点按顶级处理，避免一次错数据让整棵树消失。 */
function buildDeptTree(rows: readonly DepartmentItem[]): DepartmentNode[] {
  const nodes = new Map<number, DepartmentNode>();
  for (const row of rows) nodes.set(row.id, { ...row, children: [] });

  const roots: DepartmentNode[] = [];
  for (const row of rows) {
    const node = nodes.get(row.id);
    if (!node) continue;
    const parent = nodes.get(row.pid);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const sort = (items: DepartmentNode[]): void => {
    items.sort((a, b) => b.weigh - a.weigh || a.id - b.id);
    for (const item of items) sort(item.children);
  };
  sort(roots);

  /**
   * 节点数字 = 自己 + 所有下级项目的人数，和列表「点项目（含子项目）」的筛选口径一致。
   * 这是组织树的静态统计，不受搜索/状态/性别筛选影响。
   */
  const sumMembers = (node: DepartmentNode): number => {
    node.userCount += node.children.reduce((sum, child) => sum + sumMembers(child), 0);
    return node.userCount;
  };
  roots.forEach(sumMembers);
  return roots;
}

/** 非超管的「全部」其实只是本项目及下级，文案不能骗人。 */
const isScoped = computed(() => !permissionStore.isSuper);

/** 树的根节点 id 固定 0 —— 点它就是取消项目筛选。 */
const deptTree = computed<DepartmentNode[]>(() => [
  {
    id: 0,
    pid: -1,
    name: isScoped.value ? t('auth.user.departmentScope') : t('auth.user.departmentAll'),
    leader: '',
    phone: '',
    weigh: 0,
    status: 1,
    // 不用筛选后的 total：切部门/搜索时这个数字应该一直是「可见的全部人员」。
    userCount: allTotal.value,
    createTime: 0,
    updateTime: 0,
    children: buildDeptTree(departments.value),
  },
]);

const deptTreeProps = { label: 'name', children: 'children' } as const;

const rules = computed<FormRules>(() => ({
  username: [
    { required: true, message: t('auth.user.username'), trigger: 'blur' },
    { min: 3, max: 20, message: t('auth.user.usernameHint'), trigger: 'blur' },
    {
      pattern: /^[A-Za-z0-9_-]+$/,
      message: t('auth.user.usernameHint'),
      trigger: 'blur',
    },
  ],
  password: [
    {
      validator: (_rule: unknown, value: string, callback: (error?: Error) => void) => {
        // 编辑不走这个字段：改密码在「重置密码」里，入口唯一才不会两处规则不一致。
        if (!editingId.value && !value) return callback(new Error(t('auth.user.password')));
        if (value && value.length < 6) return callback(new Error(t('auth.user.passwordHint')));
        return callback();
      },
      trigger: 'blur',
    },
  ],
  roles: [
    {
      validator: (_rule: unknown, value: number[], callback: (error?: Error) => void) => {
        if (!value || value.length === 0) return callback(new Error(t('auth.user.assignEmpty')));
        return callback();
      },
      trigger: 'change',
    },
  ],
  email: [
    {
      validator: (_rule: unknown, value: string, callback: (error?: Error) => void) => {
        if (!value || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return callback();
        return callback(new Error(t('auth.user.emailHint')));
      },
      trigger: 'blur',
    },
  ],
  mobile: [
    {
      validator: (_rule: unknown, value: string, callback: (error?: Error) => void) => {
        if (!value || /^[0-9+\-() ]{5,20}$/.test(value)) return callback();
        return callback(new Error(t('auth.user.mobileHint')));
      },
      trigger: 'blur',
    },
  ],
  idCard: [
    {
      validator: (_rule: unknown, value: string, callback: (error?: Error) => void) => {
        if (!value || /^\d{17}[\dXx]$/.test(value)) return callback();
        return callback(new Error(t('auth.user.idCardHint')));
      },
      trigger: 'blur',
    },
  ],
}));

const passwordRules = computed<FormRules>(() => ({
  password: [
    { required: true, message: t('auth.user.password'), trigger: 'blur' },
    { min: 6, message: t('auth.user.passwordHint'), trigger: 'blur' },
  ],
}));

async function load(): Promise<void> {
  loading.value = true;
  try {
    const result = await fetchUsers({
      page: page.value,
      limit: limit.value,
      keyword: keyword.value,
      status: status.value,
      gender: gender.value,
      departmentId: departmentId.value,
      roleId: roleFilter.value,
    });
    list.value = result.list;
    total.value = result.total;
    allTotal.value = result.allTotal;
    // 删掉当前页最后一条后别停在空页：往前退一页再拉。
    if (result.list.length === 0 && result.total > 0 && page.value > 1) {
      page.value -= 1;
      await load();
    }
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    loading.value = false;
  }
}

/** 左树数据：进页面就拉一次，之后只在增删改项目后才需要刷新。 */
async function loadDepartments(): Promise<void> {
  try {
    const result = await fetchDepartments();
    departments.value = result.list;
  } catch {
    // 没有项目管理权限时不打断用户列表：树里只剩「全部项目」。
    departments.value = [];
  }
}

/** 角色与项目只在打开弹窗时取：没有这些权限的人也能正常浏览账号列表。 */
async function ensureRoleOptions(): Promise<void> {
  if (roleOptions.value.length > 0) return;
  try {
    // 走「可分配角色」接口而不是角色列表：只被授予新增/编辑/分配角色的人
    // 没有角色管理的查看权限，也能正常选角色。
    const result = await fetchAssignableRoles();
    roleOptions.value = result.list.map((role) => ({ id: role.id, name: role.name }));
  } catch {
    roleOptions.value = [];
  }
}

function search(): void {
  page.value = 1;
  void load();
}

function resetFilter(): void {
  keyword.value = '';
  status.value = '';
  gender.value = '';
  departmentId.value = 0;
  roleFilter.value = 0;
  deptKeyword.value = '';
  page.value = 1;
  void load();
}

/** 点树只做一件事：换筛选条件。可见范围由服务端兜底，越界参数也只会得到空列表。 */
function onDeptClick(data: DepartmentNode): void {
  if (departmentId.value === data.id) return;
  departmentId.value = data.id;
  page.value = 1;
  void load();
}

/** 工具栏的「项目」下拉：和左树是同一个筛选条件，改哪边都一样。 */
function onDeptFilterChange(): void {
  page.value = 1;
  void load();
}

/** 从下拉换了项目，树的选中态要跟过去，否则两边显示的不是同一个条件。 */
watch(departmentId, (value) => {
  deptTreeRef.value?.setCurrentKey(value);
});

/** el-tree 自带的过滤：命中的节点连同它的父链一起保留。 */
function filterDept(value: string, data: unknown): boolean {
  if (!value) return true;
  return String((data as DepartmentNode).name ?? '').includes(value);
}

watch(deptKeyword, (value) => {
  deptTreeRef.value?.filter(value.trim());
});

function onSelectionChange(rows: UserItem[]): void {
  selection.value = rows;
}

/** 自己这一行不能批量操作：服务端会拒绝「对自己执行」，与其报错不如不让选。 */
function selectable(raw: unknown): boolean {
  return !(raw as UserItem).self;
}

/** el-table 插槽的行类型是 DefaultRow，入口处统一收窄成业务类型。 */
function initial(raw: unknown): string {
  const row = raw as UserItem;
  return (row.nickname || row.username).slice(0, 1).toUpperCase();
}

/** 序号跨页连续：第 2 页第 1 行是 11，不是 1。 */
function rowIndex(index: number): number {
  return (page.value - 1) * limit.value + index + 1;
}

/** 表单里的项目数组：兼容老接口只回 departmentId 的情况。 */
function projectIdsOf(row: UserItem): number[] {
  if (Array.isArray(row.departmentIds) && row.departmentIds.length > 0) return [...row.departmentIds];
  return row.departmentId > 0 ? [row.departmentId] : [];
}

/** 新增账号默认预选左树当前项目；非超管站在根节点时退回自己的项目。 */
function defaultProjectIds(): number[] {
  const id = isScoped.value
    ? (departmentId.value || permissionStore.adminInfo?.departmentId || 0)
    : departmentId.value;
  return id > 0 ? [id] : [];
}

function openCreate(): void {
  editingId.value = null;
  editingSelf.value = false;
  Object.assign(form, {
    username: '',
    password: '',
    nickname: '',
    position: '',
    attendanceSalary: null,
    actualSalary: null,
    resignDate: '',
    bankName: '',
    bankAccount: '',
    bankCode: '',
    email: '',
    mobile: '',
    idCard: '',
    motto: '',
    gender: 'unknown' as const,
    status: 'enable',
    // 在某个项目下点「新增账号」时，默认就落在这个项目里 —— 少一次选择。
    departmentIds: defaultProjectIds(),
    roles: [],
  });
  // 新建账号没有历史银行资料，空值可以直接提交。
  bankLoading.value = false;
  bankLoaded.value = true;
  bankLoadFailed.value = false;
  dialogVisible.value = true;
  void ensureRoleOptions();
  void nextTick(() => formRef.value?.clearValidate());
}

/**
 * 弹窗关闭后立刻抹掉明文。
 *
 * `destroy-on-close` 只销毁 DOM，`form` 这个响应式对象还在内存里；
 * 不清掉的话，关掉弹窗之后打开控制台仍能把刚才的工资卡读出来。
 */
function clearSensitiveForm(): void {
  form.bankName = '';
  form.bankAccount = '';
  form.bankCode = '';
  form.idCard = '';
  bankLoaded.value = false;
  bankLoadFailed.value = false;
}

/**
 * 编辑时单条取完整涉密资料（银行三件 + 身份证）。
 *
 * 列表里只有脱敏值，直接回填会把 `****` 当成新账号存回去 —— 所以这里必须
 * 走「查看完整」接口。取不到就把字段留空并且**不随编辑提交**，
 * 服务端对「未传」的涉密字段保持原值。
 */
async function loadBankForEdit(id: number): Promise<void> {
  bankLoading.value = true;
  bankLoaded.value = false;
  bankLoadFailed.value = false;
  try {
    const info = await fetchUserBankInfo(id);
    // 请求返回前用户可能已经关掉弹窗又打开了别人，别把资料填错人。
    if (editingId.value !== id) return;
    form.bankName = info.bankName;
    form.bankAccount = info.bankAccount;
    form.bankCode = info.bankCode;
    form.idCard = info.idCard ?? '';
    bankLoaded.value = true;
  } catch (error) {
    if (editingId.value === id) {
      bankLoadFailed.value = true;
      ElMessage.warning((error as Error).message);
    }
  } finally {
    if (editingId.value === id) bankLoading.value = false;
  }
}

function openEdit(raw: unknown): void {
  const row = raw as UserItem;
  editingId.value = row.id;
  editingSelf.value = row.self;
  Object.assign(form, {
    username: row.username,
    password: '',
    nickname: row.nickname,
    position: row.position ?? '',
    attendanceSalary: row.attendanceSalary ?? null,
    actualSalary: row.actualSalary ?? null,
    resignDate: row.resignDate ?? '',
    // 列表里是脱敏值，先清空，等「查看完整」接口回来再填。
    bankName: '',
    bankAccount: '',
    bankCode: '',
    email: row.email,
    mobile: row.mobile,
    // 身份证同理：列表只给掩码，等查看接口回来再回填。
    idCard: '',
    motto: row.motto,
    gender: (row.gender || 'unknown') as 'unknown' | 'male' | 'female',
    status: row.status,
    departmentIds: projectIdsOf(row),
    roles: row.roles.map((role) => role.id),
  });
  dialogVisible.value = true;
  void ensureRoleOptions();
  void nextTick(() => formRef.value?.clearValidate());
  void loadBankForEdit(row.id);
}

async function submit(): Promise<void> {
  if (!formRef.value) return;
  const valid = await formRef.value.validate().catch(() => false);
  if (!valid) return;

  submitting.value = true;
  try {
    const payload: UserPayload = {
      username: form.username,
      nickname: form.nickname,
      position: form.position,
      attendanceSalary: form.attendanceSalary,
      actualSalary: form.actualSalary,
      resignDate: form.resignDate || '',
      email: form.email,
      mobile: form.mobile,
      motto: form.motto,
      gender: form.gender,
      status: form.status,
      departmentIds: form.departmentIds,
      departmentId: form.departmentIds[0] ?? 0,
      roles: form.roles,
      ...(form.password ? { password: form.password } : {}),
    };
    // 涉密字段只有「确实拿到了明文」才回传：读取失败就省略，
    // 服务端对未传的字段保留原值 —— 否则会把一串星号写进库里。
    if (bankLoaded.value) {
      payload.bankName = form.bankName;
      payload.bankAccount = form.bankAccount;
      payload.bankCode = form.bankCode;
      payload.idCard = form.idCard;
    }
    if (editingId.value) await editUser({ ...payload, id: editingId.value });
    else await addUser(payload);
    ElMessage.success(t('auth.common.success'));
    dialogVisible.value = false;
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    submitting.value = false;
  }
}

async function confirm(
  message: string,
  title: string,
  confirmText = t('auth.common.save'),
): Promise<boolean> {
  const result = await ElMessageBox.confirm(message, title, {
    type: 'warning',
    confirmButtonText: confirmText,
    cancelButtonText: t('auth.common.cancel'),
  }).catch(() => false);
  return Boolean(result);
}

async function remove(raw: unknown): Promise<void> {
  const row = raw as UserItem;
  const okToDelete = await confirm(
    `${t('auth.common.confirmDelete')}\n${row.username}`,
    t('auth.user.title'),
    t('auth.action.delete'),
  );
  if (!okToDelete) return;

  try {
    await deleteUsers([row.id]);
    ElMessage.success(t('auth.common.success'));
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

async function batchRemove(): Promise<void> {
  if (selection.value.length === 0) return;
  const okToDelete = await confirm(
    t('auth.user.confirmBatchDelete', { count: selection.value.length }),
    t('auth.user.batchDelete'),
    t('auth.action.delete'),
  );
  if (!okToDelete) return;

  try {
    await deleteUsers(selection.value.map((row) => row.id));
    ElMessage.success(t('auth.common.success'));
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

async function applyStatus(ids: number[], next: 'enable' | 'disable'): Promise<void> {
  if (next === 'disable') {
    const okToDisable = await confirm(
      t('auth.user.confirmDisable', { count: ids.length }),
      t('auth.user.title'),
      t('auth.user.disable'),
    );
    if (!okToDisable) return;
  }
  try {
    await setUsersStatus(ids, next);
    ElMessage.success(t('auth.common.success'));
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

function toggleStatus(raw: unknown, enable: boolean): void {
  const row = raw as UserItem;
  void applyStatus([row.id], enable ? 'enable' : 'disable');
}

function batchStatus(next: 'enable' | 'disable'): void {
  if (selection.value.length === 0) return;
  void applyStatus(
    selection.value.map((row) => row.id),
    next,
  );
}

// --- 批量修改角色 / 项目 -----------------------------------------------------

/*
 * 两件事都走「ids + mode」的批量接口：服务端先整单校验、再一个事务写入，不做部分成功。
 *
 * 默认方式的取法不一样，是按误操作的代价来的：
 *   · 角色默认「替换」——「这批人统一成某个角色」是最常见的诉求；
 *   · 项目默认「追加」——替换会把别人原有项目全删掉（主项目也会变），而追加只是补一个。
 */
const batchRoleVisible = ref(false);
const batchRoleMode = ref<AssignMode>('replace');
const batchRoleIds = ref<number[]>([]);
const batchRoleSubmitting = ref(false);
const batchDeptVisible = ref(false);
const batchDeptMode = ref<AssignMode>('append');
const batchDeptIds = ref<number[]>([]);
const batchDeptSubmitting = ref(false);

function openBatchRoles(): void {
  if (selection.value.length === 0) return;
  batchRoleMode.value = 'replace';
  batchRoleIds.value = [];
  batchRoleVisible.value = true;
  void ensureRoleOptions();
}

async function submitBatchRoles(): Promise<void> {
  const ids = selection.value.map((row) => row.id);
  if (ids.length === 0) return;
  if (batchRoleIds.value.length === 0) {
    ElMessage.warning(t('auth.user.assignEmpty'));
    return;
  }

  const okToRun = await confirm(
    t(
      batchRoleMode.value === 'replace'
        ? 'auth.user.confirmBatchRoleReplace'
        : 'auth.user.confirmBatchRoleAppend',
      { count: ids.length },
    ),
    t('auth.user.batchRoles'),
    t('auth.user.batchConfirm'),
  );
  if (!okToRun) return;

  batchRoleSubmitting.value = true;
  try {
    const result = await batchAssignUserRoles(ids, batchRoleIds.value, batchRoleMode.value);
    ElMessage.success(t('auth.user.batchDone', { count: result.updated }));
    batchRoleVisible.value = false;
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    batchRoleSubmitting.value = false;
  }
}

function openBatchDepartments(): void {
  if (selection.value.length === 0) return;
  batchDeptMode.value = 'append';
  batchDeptIds.value = [];
  batchDeptVisible.value = true;
  if (departments.value.length === 0) void loadDepartments();
}

async function submitBatchDepartments(): Promise<void> {
  const ids = selection.value.map((row) => row.id);
  if (ids.length === 0) return;
  if (batchDeptIds.value.length === 0) {
    ElMessage.warning(t('auth.user.batchDeptEmpty'));
    return;
  }

  const okToRun = await confirm(
    t(
      batchDeptMode.value === 'replace'
        ? 'auth.user.confirmBatchDeptReplace'
        : 'auth.user.confirmBatchDeptAppend',
      { count: ids.length },
    ),
    t('auth.user.batchDepartments'),
    t('auth.user.batchConfirm'),
  );
  if (!okToRun) return;

  batchDeptSubmitting.value = true;
  try {
    const result = await batchAssignUserDepartments(ids, batchDeptIds.value, batchDeptMode.value);
    ElMessage.success(t('auth.user.batchDone', { count: result.updated }));
    batchDeptVisible.value = false;
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    batchDeptSubmitting.value = false;
  }
}

/**
 * 详情：资料 + 该账号最近的操作。
 *
 * 日志是全员可见的（服务端不再按登录人裁剪），所以这里不需要再判超管。
 */
async function openDetail(raw: unknown): Promise<void> {
  const row = raw as UserItem;
  detailTarget.value = row;
  detailLogs.value = [];
  // 详情默认脱敏；上次点开的完整值不能跟着带到下一个人身上。
  bankRevealVisible.value = false;
  bankRevealData.value = null;
  detailVisible.value = true;

  detailLoading.value = true;
  try {
    const result = await fetchLogs({ userId: row.id, limit: 8 });
    detailLogs.value = result.list;
  } catch {
    // 日志是附加信息，拉不到不影响看账号资料。
    detailLogs.value = [];
  } finally {
    detailLoading.value = false;
  }
}

/**
 * 查看完整银行信息。
 *
 * 完整值只在这里出现一次，关掉弹窗即丢；接口是 POST，服务端会记录
 * 「谁在什么时候看了谁的工资卡」。不缓存、不写进列表数据。
 */
async function openBankReveal(row: UserItem): Promise<void> {
  bankRevealTarget.value = row;
  bankRevealData.value = null;
  bankRevealVisible.value = true;
  bankRevealLoading.value = true;
  try {
    bankRevealData.value = await fetchUserBankInfo(row.id);
  } catch (error) {
    ElMessage.error((error as Error).message);
    bankRevealVisible.value = false;
  } finally {
    bankRevealLoading.value = false;
  }
}

/** 分配角色：走编辑接口但只改角色，不动其他字段。 */
function openAssign(raw: unknown): void {
  const row = raw as UserItem;
  assignTarget.value = row;
  assignRoles.value = row.roles.map((role) => role.id);
  assignVisible.value = true;
  void ensureRoleOptions();
}

async function submitAssign(): Promise<void> {
  const row = assignTarget.value;
  if (!row) return;
  if (assignRoles.value.length === 0) {
    ElMessage.warning(t('auth.user.assignEmpty'));
    return;
  }

  assignSubmitting.value = true;
  try {
    // 只提交角色：账号的其它字段（昵称、项目、涉密资料）一律不碰。
    await assignUserRoles(row.id, assignRoles.value);
    ElMessage.success(t('auth.common.success'));
    assignVisible.value = false;
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    assignSubmitting.value = false;
  }
}

/** 操作列的「三个圆点」下拉：把低频且有破坏性的动作收进去。 */
function onRowCommand(command: unknown, raw: unknown): void {
  switch (String(command)) {
    case 'roles':
      openAssign(raw);
      break;
    case 'department':
      openAssignDepartment(raw);
      break;
    case 'delete':
      void remove(raw);
      break;
  }
}

function openAssignDepartment(raw: unknown): void {
  const row = raw as UserItem;
  deptAssignTarget.value = row;
  deptAssignIds.value = projectIdsOf(row);
  deptAssignVisible.value = true;
  if (departments.value.length === 0) void loadDepartments();
}

async function submitAssignDepartment(): Promise<void> {
  const row = deptAssignTarget.value;
  if (!row) return;
  deptAssignSubmitting.value = true;
  try {
    // 只提交项目归属：主项目取多选的第一项由服务端统一处理。
    await assignUserDepartments(row.id, deptAssignIds.value);
    ElMessage.success(t('auth.common.success'));
    deptAssignVisible.value = false;
    await load();
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    deptAssignSubmitting.value = false;
  }
}

/** 性别展示：未知值按「保密」处理，和写入侧的白名单保持一致。 */
function genderText(value: string | undefined): string {
  if (value === 'male') return t('auth.user.genderMale');
  if (value === 'female') return t('auth.user.genderFemale');
  return t('auth.user.genderUnknown');
}

/**
 * 工资金额展示：`¥8,500.00`，未填（null）= `—`。
 *
 * 只在展示层格式化：提交时回传的仍是数字，避免「8,500.00」被当成字符串再解析一遍。
 * locale 固定 zh-CN，服务端与浏览器渲染出来的千分位一致，不会因此产生水合差异。
 */
function salaryText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 身份证号只用于匹配，详情页按「前 6 + 后 4」脱敏展示。 */function maskIdCard(value: string | undefined): string {
  if (!value) return '—';
  // 后端已经脱敏过（列表只回掩码），再掩一次没有意义，原样展示。
  if (value.includes('*') || value.length < 10) return value;
  return `${value.slice(0, 6)}********${value.slice(-4)}`;
}

/** 日志里的 title 存的是 i18n key（如 auth.action.delete），展示前翻一下。 */
function logTitle(log: AdminLogItem): string {
  const title = log.title || log.url;
  return title.startsWith('auth.') || title.startsWith('layout.') ? t(title) : title;
}

function openReset(raw: unknown): void {
  const row = raw as UserItem;
  passwordTarget.value = row;
  passwordForm.password = '';
  passwordVisible.value = true;
  void nextTick(() => passwordFormRef.value?.clearValidate());
}

async function submitReset(): Promise<void> {
  if (!passwordFormRef.value || !passwordTarget.value) return;
  const valid = await passwordFormRef.value.validate().catch(() => false);
  if (!valid) return;

  passwordSubmitting.value = true;
  try {
    await resetUserPassword(passwordTarget.value.id, passwordForm.password);
    ElMessage.success(t('auth.common.success'));
    passwordVisible.value = false;
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    passwordSubmitting.value = false;
  }
}

function resetImportState(): void {
  importFileName.value = '';
  importFile.value = null;
  importPreview.value = null;
  importOutcome.value = null;
  importIgnoredColumns.value = [];
  importDefaultPassword.value = '';
  importParsing.value = false;
  importSubmitting.value = false;
  Object.assign(importStrategies, {
    onUsername: 'skip',
    onEmail: 'skip',
    onMobile: 'skip',
  } satisfies UserImportStrategies);
}

function openImport(): void {
  resetImportState();
  importVisible.value = true;
}

/**
 * 选完文件立刻解析：先给结论，再让人决定策略。
 *
 * 反过来的流程（先设策略再上传）会让人对着「用户已存在怎么办」发愣 ——
 * 他还不知道文件里到底有没有重复。
 */
function onImportFileChange(uploadFile: UploadFile): void {
  const raw = uploadFile.raw;
  if (!raw) return;
  if (!/\.(xlsx|xls)$/i.test(raw.name)) {
    ElMessage.error(t('auth.user.importFormat'));
    return;
  }
  importFile.value = raw;
  importFileName.value = raw.name;
  importPreview.value = null;
  importOutcome.value = null;
  void parseImport();
}

async function parseImport(): Promise<void> {
  if (!importFile.value) return;
  importParsing.value = true;
  try {
    const result = await importUsers(importFile.value, 'parse', importStrategies);
    importPreview.value = result.preview;
    importIgnoredColumns.value = result.ignoredColumns ?? [];
    importDefaultPassword.value = result.defaultPassword ?? '';
    importFileName.value = result.fileName || importFileName.value;
  } catch (error) {
    importPreview.value = null;
    ElMessage.error((error as Error).message);
  } finally {
    importParsing.value = false;
  }
}

async function downloadImportTemplate(): Promise<void> {
  try {
    saveBase64File(await fetchUserImportTemplate());
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

async function submitImport(): Promise<void> {
  if (!importFile.value) return;
  importSubmitting.value = true;
  try {
    const result = await importUsers(importFile.value, 'commit', importStrategies);
    const outcome = result.outcome;
    if (!outcome) return;

    if (outcome.aborted) {
      // 回滚过了：抽屉留着，让人把那一行改掉再重试。
      ElMessage.error(
        t('auth.user.importAborted', {
          line: outcome.abortedLine,
          reason: outcome.abortedReason,
        }),
      );
      return;
    }

    importOutcome.value = outcome;
    importIgnoredColumns.value = result.ignoredColumns ?? [];
    importDefaultPassword.value = result.defaultPassword ?? importDefaultPassword.value;
    await load();
    await nextTick();
    importResultRef.value?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (outcome.created + outcome.updated > 0) {
      ElMessage.success(
        t('auth.user.importDone', {
          created: outcome.created,
          updated: outcome.updated,
          skipped: outcome.skipped,
        }),
      );
    }
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    importSubmitting.value = false;
  }
}

/** 导出当前筛选结果：导出的口径与表格里看到的一致（服务端共用同一套 where）。 */
async function doExport(): Promise<void> {
  exporting.value = true;
  try {
    const file = await exportUsers({
      keyword: keyword.value,
      status: status.value,
      gender: gender.value,
      departmentId: departmentId.value,
      roleId: roleFilter.value,
    });
    saveBase64File(file);
    ElMessage.success(t('auth.user.exportDone', { total: file.total ?? 0 }));
    if (file.truncated) ElMessage.warning(t('auth.user.exportTruncated'));
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    exporting.value = false;
  }
}

onMounted(() => {
  void load();
  void loadDepartments();
  // 角色筛选的选项：拿不到「可分配角色」就保持空数组，页面上那个下拉会自动隐藏。
  void ensureRoleOptions();
});
</script>

<template>
  <div class="page-fill users-page">
    <!-- 首屏（整页还是空的）用整页转圈；有数据之后的翻页/搜索交给表格自己的遮罩 -->
    <div v-if="pageLoading" class="users-loading">
      <NomiSpinner :size="58" :label="t('app.loading')" />
    </div>

    <div class="users-layout">
      <!-- 左侧：项目树。搜索框在上、树在下，树自己滚（整页不滚）。 -->
      <aside class="dept-panel">
        <ElInput
          v-model="deptKeyword"
          class="dept-search"
          :placeholder="t('auth.user.departmentSearch')"
          clearable
        />
        <p v-if="isScoped" class="scope-hint">{{ t('auth.user.scopeHint') }}</p>
        <div class="dept-tree">
          <ElTree
            ref="deptTreeRef"
            :data="deptTree"
            :props="deptTreeProps"
            node-key="id"
            :current-node-key="departmentId"
            :filter-node-method="filterDept"
            default-expand-all
            highlight-current
            :expand-on-click-node="false"
            @node-click="onDeptClick"
          >
            <template #default="{ data }">
              <span class="dept-node">
                <span class="dept-node__label">{{ data.name }}</span>
                <span v-if="data.userCount" class="dept-node__count">{{ data.userCount }}</span>
              </span>
            </template>
          </ElTree>
        </div>
      </aside>

      <section class="page-content">
        <div class="toolbar">
          <ElInput
            v-model="keyword"
            class="toolbar-search"
            :placeholder="t('auth.user.keyword')"
            clearable
            @keyup.enter="search"
            @clear="search"
          />
          <!--
            项目筛选与左树是同一个条件（改哪边都同步）；角色筛选只有拿得到
            「可分配角色」时才显示 —— 没有这个权限的人照样能正常看列表。
          -->
          <ElSelect
            v-model="departmentId"
            class="toolbar-dept"
            filterable
            @change="onDeptFilterChange"
          >
            <!-- 非超管的「全部」其实只是本项目及下级，文案和左树根节点保持一致 -->
            <ElOption
              :label="isScoped ? t('auth.user.departmentScope') : t('auth.user.departmentAll')"
              :value="0"
            />
            <ElOption
              v-for="dept in departments"
              :key="dept.id"
              :label="dept.name"
              :value="dept.id"
            />
          </ElSelect>
          <ElSelect
            v-if="roleOptions.length > 0"
            v-model="roleFilter"
            class="toolbar-role"
            @change="search"
          >
            <ElOption :label="t('auth.common.all')" :value="0" />
            <ElOption v-for="role in roleOptions" :key="role.id" :label="role.name" :value="role.id" />
          </ElSelect>
          <ElSelect v-model="status" class="toolbar-status" clearable @change="search">
            <ElOption :label="t('auth.common.all')" value="" />
            <ElOption :label="t('auth.common.enabled')" value="enable" />
            <ElOption :label="t('auth.common.disabled')" value="disable" />
          </ElSelect>
          <ElSelect
            v-model="gender"
            class="toolbar-gender"
            clearable
            :placeholder="t('auth.user.gender')"
            @change="search"
          >
            <ElOption :label="t('auth.common.all')" value="" />
            <ElOption :label="t('auth.user.genderUnknown')" value="unknown" />
            <ElOption :label="t('auth.user.genderMale')" value="male" />
            <ElOption :label="t('auth.user.genderFemale')" value="female" />
          </ElSelect>
          <div class="toolbar-actions">
            <ElButton type="primary" @click="search">{{ t('auth.action.search') }}</ElButton>
            <ElButton @click="resetFilter">{{ t('auth.action.reset') }}</ElButton>
          </div>
          <div class="toolbar-tools">
            <ElButton v-if="auth('index')" :loading="exporting" @click="doExport">
              {{ t('auth.user.export') }}
            </ElButton>
            <ElButton v-if="auth('add')" @click="openImport">
              {{ t('auth.user.import') }}
            </ElButton>
            <ElButton v-if="auth('add')" type="primary" @click="openCreate">
              {{ t('auth.user.add') }}
            </ElButton>
          </div>
        </div>

        <div v-if="selection.length > 0" class="batch-bar">
          <span class="batch-count">{{ t('auth.user.selected', { count: selection.length }) }}</span>
          <ElButton v-if="auth('status')" size="small" @click="batchStatus('enable')">
            {{ t('auth.user.batchEnable') }}
          </ElButton>
          <ElButton v-if="auth('status')" size="small" @click="batchStatus('disable')">
            {{ t('auth.user.batchDisable') }}
          </ElButton>
          <ElButton v-if="auth('assignRole')" size="small" @click="openBatchRoles">
            {{ t('auth.user.batchRoles') }}
          </ElButton>
          <ElButton v-if="auth('assignDept')" size="small" @click="openBatchDepartments">
            {{ t('auth.user.batchDepartments') }}
          </ElButton>
          <ElButton v-if="auth('del')" size="small" type="danger" plain @click="batchRemove">
            {{ t('auth.user.batchDelete') }}
          </ElButton>
        </div>

        <div ref="tableWrap" class="nomi-table-fill">
          <!--
            固定列：序号 + 昵称（左）、操作（右）。中间几列给固定宽度而不是 min-width，
            否则 Element 会「拉伸填满」而不是「溢出滚动」，横向滚动条永远不会出现。
          -->
          <ElTable
            v-loading="loading && list.length > 0"
            :height="tableHeight"
            :data="list"
            row-key="id"
            border
            stripe
            :empty-text="t('auth.user.empty')"
            @selection-change="onSelectionChange"
          >
            <ElTableColumn
              v-if="canBatch"
              type="selection"
              :width="isNarrow ? 40 : 46"
              :fixed="isMobile ? false : 'left'"
              :selectable="selectable"
            />
            <ElTableColumn
              :label="t('auth.user.seq')"
              :width="isNarrow ? 48 : 62"
              :fixed="isMobile ? false : 'left'"
            >
              <template #default="{ $index }">{{ rowIndex($index) }}</template>
            </ElTableColumn>
            <ElTableColumn
              :label="t('auth.user.nickname')"
              :width="isMobile ? 130 : 220"
              :fixed="isMobile ? false : 'left'"
            >
              <template #default="{ row }">
                <div class="user-cell">
                  <span class="user-avatar">{{ initial(row) }}</span>
                  <span class="user-meta">
                    <span class="user-name-line">
                      <strong class="user-name">{{ row.nickname || row.username }}</strong>
                      <ElTag v-if="row.self" size="small" type="success">{{ t('auth.user.self') }}</ElTag>
                      <ElTag v-if="row.isSuper" size="small" type="danger">{{ t('auth.user.super') }}</ElTag>
                    </span>
                    <span class="user-account">@{{ row.username }}</span>
                  </span>
                </div>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isMobile" :label="t('auth.user.position')" width="110">
              <template #default="{ row }">
                <span :class="{ muted: !row.position }">{{ row.position || '—' }}</span>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isMobile" :label="t('auth.user.salary')" width="170">
              <template #default="{ row }">
                <div class="salary-cell">
                  <span :class="{ muted: row.attendanceSalary === null }">
                    <em>{{ t('auth.user.attendanceSalaryShort') }}</em>
                    {{ salaryText(row.attendanceSalary) }}
                  </span>
                  <span :class="{ muted: row.actualSalary === null }">
                    <em>{{ t('auth.user.actualSalaryShort') }}</em>
                    {{ salaryText(row.actualSalary) }}
                  </span>
                </div>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isMobile" :label="t('auth.user.bankInfo')" width="190">
              <template #default="{ row }">
                <span v-if="!row.bankName && !row.bankAccount && !row.bankCode" class="muted">—</span>
                <span v-else class="bank-cell">
                  <span>{{ row.bankName || '—' }}</span>
                  <span class="muted">
                    {{ [row.bankAccount, row.bankCode].filter(Boolean).join(' / ') }}
                  </span>
                </span>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isMobile" :label="t('auth.user.department')" width="140">
              <template #default="{ row }">
                <span :class="{ muted: !row.departmentName }">
                  {{ row.departmentName || t('auth.user.departmentNone') }}
                </span>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isMobile" :label="t('auth.user.roles')" width="160">
              <template #default="{ row }">
                <ElTag v-for="role in row.roles" :key="role.id" size="small" class="role-tag">
                  {{ role.name }}
                </ElTag>
                <span v-if="row.roles.length === 0" class="muted">{{ t('auth.user.noGroups') }}</span>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isMobile" :label="t('auth.user.contact')" width="180">
              <template #default="{ row }">
                <div class="contact-cell">
                  <span :class="{ muted: !row.email }">{{ row.email || '—' }}</span>
                  <span class="contact-mobile" :class="{ muted: !row.mobile }">{{ row.mobile || '—' }}</span>
                </div>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isMobile" :label="t('auth.user.gender')" width="80">
              <template #default="{ row }">{{ genderText(row.gender) }}</template>
            </ElTableColumn>
            <!-- 状态统一用开关：无权限/不能动自己时置灰，仍然显示真实状态；停用态是红色 -->
            <ElTableColumn :label="t('auth.common.status')" :width="isNarrow ? 76 : 92">
              <template #default="{ row }">
                <ElSwitch
                  :model-value="row.status === 'enable'"
                  size="small"
                  width="58"
                  inline-prompt
                  :active-text="t('auth.user.enableShort')"
                  :inactive-text="t('auth.user.disableShort')"
                  style="--el-switch-off-color: var(--el-color-danger)"
                  :disabled="!auth('status') || !row.operable || row.self"
                  @change="(value: string | number | boolean) => toggleStatus(row, Boolean(value))"
                />
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isMobile" :label="t('auth.user.lastLogin')" width="170">
              <template #default="{ row }">
                <div v-if="row.lastLoginTime" class="login-cell">
                  <span>{{ formatDateTime(row.lastLoginTime) }}</span>
                  <span v-if="row.lastLoginIp" class="login-ip">{{ row.lastLoginIp }}</span>
                </div>
                <span v-else class="muted">{{ t('auth.user.neverLogin') }}</span>
              </template>
            </ElTableColumn>
            <ElTableColumn
              :label="t('auth.common.actions')"
              :width="isMobile ? 132 : 220"
              :fixed="isMobile ? false : 'right'"
            >
              <template #default="{ row }">
                <ElButton link type="primary" @click="openDetail(row)">
                  {{ t('auth.user.detail') }}
                </ElButton>
                <ElButton v-if="auth('edit') && row.operable" link type="primary" @click="openEdit(row)">
                  {{ t('auth.user.modify') }}
                </ElButton>
                <ElButton
                  v-if="auth('resetPwd') && row.operable"
                  link
                  type="primary"
                  @click="openReset(row)"
                >
                  {{ t('auth.user.resetPassword') }}
                </ElButton>
                <!--
                  低频、且有破坏性的三个动作（分配角色 / 分配项目 / 删除）收进「三个圆点」下拉，
                  操作列只留 详情 / 修改 / 重置密码 三个高频入口。
                  触发器刻意用原生 button 而不是 link 态 ElButton：link 按钮把 hover 背景
                  写死成 transparent，圆点想要一块 hover 底色得反复提优先级，不值当。
                -->
                <ElDropdown
                  v-if="row.operable && (auth('assignRole') || auth('assignDept') || (auth('del') && !row.self))"
                  class="row-more-dropdown"
                  trigger="click"
                  placement="bottom-end"
                  popper-class="user-row-more-menu"
                  @command="(command: unknown) => onRowCommand(command, row)"
                >
                  <button
                    type="button"
                    class="row-more"
                    :title="t('auth.user.moreActions')"
                    :aria-label="t('auth.user.moreActions')"
                  >
                    <span class="more-dots" aria-hidden="true"><i /><i /><i /></span>
                  </button>
                  <template #dropdown>
                    <ElDropdownMenu>
                      <ElDropdownItem v-if="auth('assignRole') && row.operable" command="roles">
                        {{ t('auth.user.assignRole') }}
                      </ElDropdownItem>
                      <ElDropdownItem v-if="auth('assignDept') && row.operable" command="department">
                        {{ t('auth.user.assignDepartment') }}
                      </ElDropdownItem>
                      <ElDropdownItem
                        v-if="auth('del') && row.operable && !row.self"
                        class="is-danger"
                        command="delete"
                        divided
                      >
                        {{ t('auth.action.delete') }}
                      </ElDropdownItem>
                    </ElDropdownMenu>
                  </template>
                </ElDropdown>
              </template>
            </ElTableColumn>
          </ElTable>
        </div>

        <div class="pager">
          <ElPagination
            v-model:current-page="page"
            v-model:page-size="limit"
            :total="total"
            :page-sizes="[10, 20, 50]"
            layout="total, sizes, prev, pager, next"
            background
            @size-change="search"
            @current-change="load"
          />
        </div>
      </section>
    </div>

    <ElDialog
      v-model="dialogVisible"
      :title="dialogTitle"
      class="nomi-user-dialog"
      width="720px"
      align-center
      destroy-on-close
      @closed="clearSensitiveForm"
    >
      <!-- 两列栅格：字段多，单列会被迫滚动；这里一屏放完，窄屏自动退化成一列 -->
      <!-- 108px 按英文最长的 Project 留的：标签右对齐，中文看不出差别，英文也不会顶到弹窗边缘 -->
      <ElForm ref="formRef" :model="form" :rules="rules" class="tip-form" label-width="108px">
        <div class="user-form-grid">
          <ElFormItem prop="username">
            <template #label>
              <span class="form-label">
                {{ t('auth.user.username') }}
                <NomiFieldTip :content="t('auth.user.usernameHint')" />
              </span>
            </template>
            <ElInput v-model="form.username" :disabled="Boolean(editingId)" maxlength="20" />
          </ElFormItem>
          <ElFormItem v-if="!editingId" prop="password" required>
            <template #label>
              <span class="form-label">
                {{ t('auth.user.password') }}
                <NomiFieldTip :content="t('auth.user.passwordHint')" />
              </span>
            </template>
            <ElInput
              v-model="form.password"
              type="password"
              show-password
              autocomplete="new-password"
            />
          </ElFormItem>
          <ElFormItem :label="t('auth.user.nickname')">
            <ElInput v-model="form.nickname" maxlength="50" :placeholder="t('auth.user.nicknameHint')" />
          </ElFormItem>
          <ElFormItem>
            <template #label>
              <span class="form-label">
                {{ t('auth.user.position') }}
                <NomiFieldTip :content="t('auth.user.positionHint')" />
              </span>
            </template>
            <!-- 职位来自「职位管理」里该项目下的字典：先选项目，再挑岗位，避免各人手填出十几种写法 -->
            <ElSelect
              v-model="form.position"
              class="full"
              filterable
              clearable
              :loading="positionLoading"
              :disabled="form.departmentIds.length === 0"
              :placeholder="
                form.departmentIds.length === 0
                  ? t('auth.user.positionPickProject')
                  : t('auth.user.positionEmpty')
              "
            >
              <ElOptionGroup
                v-for="group in positionGroups"
                :key="group.key"
                :label="group.label"
              >
                <ElOption
                  v-for="item in group.items"
                  :key="item.key"
                  :label="item.name"
                  :value="item.name"
                />
              </ElOptionGroup>
            </ElSelect>
          </ElFormItem>
          <ElFormItem :label="t('auth.user.attendanceSalary')">
            <ElInputNumber
              v-model="form.attendanceSalary"
              class="full"
              :min="0"
              :max="9999999999.99"
              :precision="2"
              :step="100"
              controls-position="right"
              :value-on-clear="null"
            />
          </ElFormItem>
          <ElFormItem :label="t('auth.user.actualSalary')">
            <ElInputNumber
              v-model="form.actualSalary"
              class="full"
              :min="0"
              :max="9999999999.99"
              :precision="2"
              :step="100"
              controls-position="right"
              :value-on-clear="null"
            />
          </ElFormItem>
          <!-- 离职日期不只是资料：考勤页的「离职扣除」靠它判断谁离职了，并从最后一次考勤往前扣工时。 -->
          <ElFormItem :label="t('auth.user.resignDate')">
            <ElDatePicker
              v-model="form.resignDate"
              class="full"
              type="date"
              value-format="YYYY-MM-DD"
              :placeholder="t('auth.user.resignDateHint')"
              clearable
            />
          </ElFormItem>
          <ElFormItem>
            <template #label>
              <span class="form-label">
                {{ t('auth.user.bankName') }}
                <NomiFieldTip :content="t('auth.user.sensitiveEncryptedHint')" />
              </span>
            </template>
            <ElInput
              v-model="form.bankName"
              maxlength="100"
              autocomplete="off"
              :disabled="bankLoading || bankLoadFailed"
              :placeholder="bankPlaceholder"
            />
          </ElFormItem>
          <ElFormItem :label="t('auth.user.bankAccount')">
            <ElInput
              v-model="form.bankAccount"
              maxlength="50"
              autocomplete="off"
              :disabled="bankLoading || bankLoadFailed"
              :placeholder="bankPlaceholder"
            />
          </ElFormItem>
          <ElFormItem :label="t('auth.user.bankCode')">
            <ElInput
              v-model="form.bankCode"
              maxlength="20"
              autocomplete="off"
              :disabled="bankLoading || bankLoadFailed"
              :placeholder="bankPlaceholder"
            />
          </ElFormItem>
          <ElFormItem :label="t('auth.user.gender')">
            <ElSelect v-model="form.gender" class="full">
              <ElOption :label="t('auth.user.genderUnknown')" value="unknown" />
              <ElOption :label="t('auth.user.genderMale')" value="male" />
              <ElOption :label="t('auth.user.genderFemale')" value="female" />
            </ElSelect>
          </ElFormItem>
          <ElFormItem>
            <template #label>
              <span class="form-label">
                {{ t('auth.user.department') }}
                <NomiFieldTip :content="t('auth.user.departmentHint')" />
              </span>
            </template>
            <ElSelect
              v-model="form.departmentIds"
              class="full"
              multiple
              filterable
              clearable
              collapse-tags
              collapse-tags-tooltip
            >
              <ElOption
                v-for="dept in departments"
                :key="dept.id"
                :label="dept.name"
                :value="dept.id"
                :disabled="dept.status !== 1"
              />
            </ElSelect>
          </ElFormItem>
          <!-- 编辑态没有密码字段，半宽项会变成奇数：状态占满一行，避免右侧留空 -->
          <ElFormItem :class="{ 'span-2': Boolean(editingId) }">
            <template #label>
              <span class="form-label">
                {{ t('auth.common.status') }}
                <NomiFieldTip v-if="editingSelf" :content="t('auth.user.selfHint')" />
              </span>
            </template>
            <ElSwitch
              :model-value="form.status === 'enable'"
              inline-prompt
              :active-text="t('auth.user.enableShort')"
              :inactive-text="t('auth.user.disableShort')"
              style="--el-switch-off-color: var(--el-color-danger)"
              :disabled="editingSelf"
              @change="(value: string | number | boolean) => (form.status = Boolean(value) ? 'enable' : 'disable')"
            />
          </ElFormItem>
          <ElFormItem :label="t('auth.user.email')" prop="email">
            <ElInput v-model="form.email" maxlength="100" />
          </ElFormItem>
          <ElFormItem :label="t('auth.user.mobile')" prop="mobile">
            <ElInput v-model="form.mobile" maxlength="20" />
          </ElFormItem>
          <ElFormItem :label="t('auth.user.idCard')" prop="idCard">
            <ElInput
              v-model="form.idCard"
              maxlength="18"
              autocomplete="off"
              :placeholder="t('auth.user.idCardHint')"
            />
          </ElFormItem>
          <ElFormItem class="span-2" prop="roles">
            <template #label>
              <span class="form-label">
                {{ t('auth.user.roles') }}
                <NomiFieldTip :content="t('auth.user.groupsHint')" />
              </span>
            </template>
            <ElSelect v-model="form.roles" multiple class="full">
              <ElOption
                v-for="role in roleOptions"
                :key="role.id"
                :label="role.name"
                :value="role.id"
              />
            </ElSelect>
          </ElFormItem>
          <ElFormItem class="span-2" :label="t('auth.user.motto')">
            <ElInput
              v-model="form.motto"
              type="textarea"
              :rows="2"
              maxlength="255"
              show-word-limit
            />
          </ElFormItem>
        </div>
      </ElForm>
      <template #footer>
        <ElButton @click="dialogVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="submitting" @click="submit">
          {{ t('auth.common.save') }}
        </ElButton>
      </template>
    </ElDialog>

    <ElDrawer v-model="detailVisible" :title="t('auth.user.detailTitle')" size="440px">
      <template v-if="detailTarget">
        <div class="detail-head">
          <span class="user-avatar detail-avatar">
            {{ (detailTarget.nickname || detailTarget.username).slice(0, 1).toUpperCase() }}
          </span>
          <div class="detail-identity">
            <strong>{{ detailTarget.nickname || detailTarget.username }}</strong>
            <span class="detail-account">@{{ detailTarget.username }}</span>
          </div>
          <ElTag v-if="detailTarget.isSuper" size="small" type="danger">
            {{ t('auth.user.super') }}
          </ElTag>
        </div>

        <h3 class="detail-title">{{ t('auth.user.basicInfo') }}</h3>
        <dl class="detail-list">
          <div>
            <dt>{{ t('auth.user.department') }}</dt>
            <dd>{{ detailTarget.departmentName || t('auth.user.departmentNone') }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.position') }}</dt>
            <dd>{{ detailTarget.position || '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.attendanceSalary') }}</dt>
            <dd>{{ salaryText(detailTarget.attendanceSalary) }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.actualSalary') }}</dt>
            <dd>{{ salaryText(detailTarget.actualSalary) }}</dd>
            <dt>{{ t('auth.user.resignDate') }}</dt>
            <dd>{{ detailTarget.resignDate || t('auth.user.resignDateEmpty') }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.bankName') }}</dt>
            <dd>{{ detailTarget.bankName || '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.bankAccount') }}</dt>
            <dd class="bank-line">
              <span>{{ detailTarget.bankAccount || '—' }}</span>
              <ElButton
                v-if="auth('edit') && detailTarget.operable"
                link
                type="primary"
                size="small"
                @click="openBankReveal(detailTarget)"
              >
                {{ t('auth.user.bankReveal') }}
              </ElButton>
            </dd>
          </div>
          <div>
            <dt>{{ t('auth.user.bankCode') }}</dt>
            <dd>{{ detailTarget.bankCode || '—' }}</dd>
          </div>
          <div class="detail-note">{{ t('auth.user.sensitiveEncryptedHint') }}</div>
          <div>
            <dt>{{ t('auth.user.gender') }}</dt>
            <dd>{{ genderText(detailTarget.gender) }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.common.status') }}</dt>
            <dd>{{ detailTarget.status === 'enable' ? t('auth.common.enabled') : t('auth.common.disabled') }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.roles') }}</dt>
            <dd>
              {{
                detailTarget.roles.length
                  ? detailTarget.roles.map((role) => role.name).join('、')
                  : t('auth.user.noGroups')
              }}
            </dd>
          </div>
          <div><dt>{{ t('auth.user.email') }}</dt><dd>{{ detailTarget.email || '—' }}</dd></div>
          <div><dt>{{ t('auth.user.mobile') }}</dt><dd>{{ detailTarget.mobile || '—' }}</dd></div>
          <div><dt>{{ t('auth.user.idCard') }}</dt><dd>{{ maskIdCard(detailTarget.idCard) }}</dd></div>
          <div><dt>{{ t('auth.user.motto') }}</dt><dd>{{ detailTarget.motto || '—' }}</dd></div>
          <div><dt>{{ t('auth.user.createTime') }}</dt><dd>{{ formatDateTime(detailTarget.createTime) }}</dd></div>
          <div>
            <dt>{{ t('auth.user.lastLogin') }}</dt>
            <dd>
              <template v-if="detailTarget.lastLoginTime">
                <span class="detail-line">{{ formatDateTime(detailTarget.lastLoginTime) }}</span>
                <span v-if="detailTarget.lastLoginIp" class="detail-line muted">
                  {{ detailTarget.lastLoginIp }}
                </span>
              </template>
              <span v-else class="muted">{{ t('auth.user.neverLogin') }}</span>
            </dd>
          </div>
          <div>
            <dt>{{ t('auth.user.loginFailure') }}</dt>
            <dd>{{ detailTarget.loginFailure }}</dd>
          </div>
        </dl>

        <h3 class="detail-title">{{ t('auth.user.recentOps') }}</h3>
        <div v-loading="detailLoading" class="detail-logs">
          <div v-for="log in detailLogs" :key="log.id" class="detail-log">
            <span class="detail-log-time">{{ formatDateTime(log.create_time) }}</span>
            <span class="detail-log-title" :title="log.url">{{ logTitle(log) }}</span>
            <span class="detail-log-ip">{{ log.ip }}</span>
          </div>
          <p v-if="!detailLoading && detailLogs.length === 0" class="muted">
            {{ t('auth.user.noOps') }}
          </p>
        </div>
      </template>

      <template #footer>
        <ElButton @click="detailVisible = false">{{ t('auth.common.close') }}</ElButton>
      </template>
    </ElDrawer>

    <!-- 完整银行信息：只在点「查看完整」时出现，关闭即清空，不写回列表数据。 -->
    <ElDialog
      v-model="bankRevealVisible"
      :title="t('auth.user.bankInfo')"
      width="420px"
      destroy-on-close
      @closed="bankRevealData = null"
    >
      <div v-loading="bankRevealLoading" class="bank-reveal">
        <p class="assign-target">
          {{ bankRevealTarget?.nickname || bankRevealTarget?.username }}
          <span class="muted">@{{ bankRevealTarget?.username }}</span>
        </p>
        <dl v-if="bankRevealData" class="detail-list">
          <div>
            <dt>{{ t('auth.user.bankName') }}</dt>
            <dd>{{ bankRevealData.bankName || '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.bankAccount') }}</dt>
            <dd>{{ bankRevealData.bankAccount || '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.bankCode') }}</dt>
            <dd>{{ bankRevealData.bankCode || '—' }}</dd>
          </div>
          <div>
            <dt>{{ t('auth.user.idCard') }}</dt>
            <dd>{{ bankRevealData.idCard || '—' }}</dd>
          </div>
        </dl>
        <p class="bank-reveal-hint">{{ t('auth.user.bankRevealHint') }}</p>
      </div>
      <template #footer>
        <ElButton @click="bankRevealVisible = false">{{ t('auth.common.close') }}</ElButton>
      </template>
    </ElDialog>

    <ElDialog v-model="assignVisible" :title="t('auth.user.assignTitle')" width="460px" destroy-on-close>
      <p class="assign-target">
        {{ assignTarget?.nickname || assignTarget?.username }}
        <span class="muted">@{{ assignTarget?.username }}</span>
      </p>
      <ElForm class="tip-form" label-width="auto">
        <ElFormItem>
          <template #label>
            <span class="form-label">
              {{ t('auth.user.roles') }}
              <NomiFieldTip :content="t('auth.user.assignHint')" />
            </span>
          </template>
          <ElSelect v-model="assignRoles" multiple class="full">
            <ElOption
              v-for="role in roleOptions"
              :key="role.id"
              :label="role.name"
              :value="role.id"
            />
          </ElSelect>
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton @click="assignVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="assignSubmitting" @click="submitAssign">
          {{ t('auth.common.save') }}
        </ElButton>
      </template>
    </ElDialog>

    <ElDialog
      v-model="deptAssignVisible"
      :title="t('auth.user.assignDepartmentTitle')"
      width="460px"
      destroy-on-close
    >
      <p class="assign-target">
        {{ deptAssignTarget?.nickname || deptAssignTarget?.username }}
        <span class="muted">@{{ deptAssignTarget?.username }}</span>
      </p>
      <ElForm class="tip-form" label-width="auto">
        <ElFormItem>
          <template #label>
            <span class="form-label">
              {{ t('auth.user.department') }}
              <NomiFieldTip :content="t('auth.user.assignDepartmentHint')" />
            </span>
          </template>
          <ElSelect
            v-model="deptAssignIds"
            class="full"
            multiple
            filterable
            clearable
            collapse-tags
            collapse-tags-tooltip
          >
            <ElOption
              v-for="dept in departments"
              :key="dept.id"
              :label="dept.name"
              :value="dept.id"
              :disabled="dept.status === 0"
            />
          </ElSelect>
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton @click="deptAssignVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="deptAssignSubmitting" @click="submitAssignDepartment">
          {{ t('auth.common.save') }}
        </ElButton>
      </template>
    </ElDialog>

    <!--
      批量修改：和上面的单条「分配角色」长得一样，多了「追加 / 替换」和一行影响面提示。
      替换会覆盖原有设置，所以确认文案里把这件事写清楚，而不是只说「确定吗」。
    -->
    <ElDialog
      v-model="batchRoleVisible"
      :title="t('auth.user.batchRoles')"
      :width="isMobile ? '92%' : '480px'"
      destroy-on-close
    >
      <p class="assign-target">{{ t('auth.user.batchTarget', { count: selection.length }) }}</p>
      <ElForm class="tip-form" label-width="auto">
        <ElFormItem :label="t('auth.user.batchMode')">
          <ElRadioGroup v-model="batchRoleMode" size="small">
            <ElRadioButton value="replace">{{ t('auth.user.batchModeReplace') }}</ElRadioButton>
            <ElRadioButton value="append">{{ t('auth.user.batchModeAppend') }}</ElRadioButton>
          </ElRadioGroup>
        </ElFormItem>
        <ElFormItem>
          <template #label>
            <span class="form-label">
              {{ t('auth.user.roles') }}
              <NomiFieldTip :content="t('auth.user.batchRoleHint')" />
            </span>
          </template>
          <ElSelect v-model="batchRoleIds" multiple class="full">
            <ElOption
              v-for="role in roleOptions"
              :key="role.id"
              :label="role.name"
              :value="role.id"
            />
          </ElSelect>
        </ElFormItem>
      </ElForm>
      <p class="batch-hint">
        {{
          batchRoleMode === 'replace'
            ? t('auth.user.batchRoleReplaceHint')
            : t('auth.user.batchRoleAppendHint')
        }}
      </p>
      <template #footer>
        <ElButton @click="batchRoleVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="batchRoleSubmitting" @click="submitBatchRoles">
          {{ t('auth.user.batchConfirm') }}
        </ElButton>
      </template>
    </ElDialog>

    <ElDialog
      v-model="batchDeptVisible"
      :title="t('auth.user.batchDepartments')"
      :width="isMobile ? '92%' : '480px'"
      destroy-on-close
    >
      <p class="assign-target">{{ t('auth.user.batchTarget', { count: selection.length }) }}</p>
      <ElForm class="tip-form" label-width="auto">
        <ElFormItem :label="t('auth.user.batchMode')">
          <ElRadioGroup v-model="batchDeptMode" size="small">
            <ElRadioButton value="append">{{ t('auth.user.batchModeAppend') }}</ElRadioButton>
            <ElRadioButton value="replace">{{ t('auth.user.batchModeReplace') }}</ElRadioButton>
          </ElRadioGroup>
        </ElFormItem>
        <ElFormItem>
          <template #label>
            <span class="form-label">
              {{ t('auth.user.department') }}
              <NomiFieldTip :content="t('auth.user.batchDeptHint')" />
            </span>
          </template>
          <ElSelect
            v-model="batchDeptIds"
            class="full"
            multiple
            filterable
            clearable
            collapse-tags
            collapse-tags-tooltip
          >
            <ElOption
              v-for="dept in departments"
              :key="dept.id"
              :label="dept.name"
              :value="dept.id"
              :disabled="dept.status === 0"
            />
          </ElSelect>
        </ElFormItem>
      </ElForm>
      <p class="batch-hint">
        {{
          batchDeptMode === 'replace'
            ? t('auth.user.batchDeptReplaceHint')
            : t('auth.user.batchDeptAppendHint')
        }}
      </p>
      <template #footer>
        <ElButton @click="batchDeptVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="batchDeptSubmitting" @click="submitBatchDepartments">
          {{ t('auth.user.batchConfirm') }}
        </ElButton>
      </template>
    </ElDialog>

    <ElDialog v-model="passwordVisible" :title="t('auth.user.resetTitle')" width="420px" destroy-on-close>
      <ElForm
        ref="passwordFormRef"
        :model="passwordForm"
        :rules="passwordRules"
        class="tip-form"
        label-width="auto"
      >
        <ElFormItem :label="t('auth.user.username')">
          <span>{{ passwordTarget?.nickname || passwordTarget?.username }}</span>
        </ElFormItem>
        <ElFormItem prop="password">
          <template #label>
            <span class="form-label">
              {{ t('auth.user.password') }}
              <NomiFieldTip :content="t('auth.user.resetHint')" />
            </span>
          </template>
          <ElInput
            v-model="passwordForm.password"
            type="password"
            show-password
            autocomplete="new-password"
          />
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton @click="passwordVisible = false">{{ t('auth.common.cancel') }}</ElButton>
        <ElButton type="primary" :loading="passwordSubmitting" @click="submitReset">
          {{ t('auth.common.save') }}
        </ElButton>
      </template>
    </ElDialog>

    <!--
      导入从右侧展开：这是一条「填模板 → 上传 → 看结论 → 定策略」的流水线，
      用抽屉而不是弹窗，是因为中间那步「预览」需要的高度和宽度都超过一个对话框。
    -->
    <ElDrawer
      v-model="importVisible"
      class="nomi-import-drawer"
      :title="t('auth.user.importTitle')"
      :size="isMobile ? '94%' : '760px'"
      destroy-on-close
    >
      <div class="import-body">
        <div class="import-tip">
          <p class="import-tip__text">{{ t('auth.user.importTip') }}</p>
          <ElButton link type="primary" @click="downloadImportTemplate">
            {{ t('auth.user.downloadTemplate') }}
          </ElButton>
        </div>

        <section class="import-step">
          <h3 class="import-step__title">
            <span class="import-step__no">1</span>{{ t('auth.user.stepParse') }}
          </h3>

          <!-- 没选文件时是拖拽区；选完之后收成一行文件名，把高度让给预览表 -->
          <ElUpload
            v-if="!importFileName"
            class="import-upload"
            drag
            action="#"
            accept=".xls,.xlsx"
            :auto-upload="false"
            :show-file-list="false"
            :on-change="onImportFileChange"
          >
            <div class="upload-inner">
              <svg class="upload-icon" viewBox="0 0 48 48" aria-hidden="true">
                <path d="M24 31V12m0 0-7.5 7.5M24 12l7.5 7.5" />
                <path d="M9 31v4.5A4.5 4.5 0 0 0 13.5 40h21a4.5 4.5 0 0 0 4.5-4.5V31" />
              </svg>
              <p class="upload-text">{{ t('auth.user.uploadHint') }}</p>
              <p class="upload-sub">{{ t('auth.user.uploadFormats') }}</p>
            </div>
          </ElUpload>

          <div v-else v-loading="importParsing" class="import-file">
            <span class="import-file__badge">XLS</span>
            <span class="import-file__name" :title="importFileName">{{ importFileName }}</span>
            <ElButton link type="primary" @click="resetImportState">
              {{ t('auth.user.reupload') }}
            </ElButton>
          </div>
        </section>

        <section class="import-step">
          <h3 class="import-step__title">
            <span class="import-step__no">2</span>{{ t('auth.user.stepStrategy') }}
          </h3>
          <div class="strategy-list">
            <div class="strategy-row">
              <span class="strategy-label">{{ t('auth.user.strategyUsername') }}</span>
              <ElRadioGroup v-model="importStrategies.onUsername" :disabled="Boolean(importOutcome)">
                <ElRadio value="skip">{{ t('auth.user.strategySkip') }}</ElRadio>
                <ElRadio value="abort">{{ t('auth.user.strategyAbort') }}</ElRadio>
                <ElRadio value="update">{{ t('auth.user.strategyUpdate') }}</ElRadio>
              </ElRadioGroup>
            </div>
            <div class="strategy-row">
              <span class="strategy-label">{{ t('auth.user.strategyEmail') }}</span>
              <ElRadioGroup v-model="importStrategies.onEmail" :disabled="Boolean(importOutcome)">
                <ElRadio value="skip">{{ t('auth.user.strategySkip') }}</ElRadio>
                <ElRadio value="abort">{{ t('auth.user.strategyAbort') }}</ElRadio>
              </ElRadioGroup>
            </div>
            <div class="strategy-row">
              <span class="strategy-label">{{ t('auth.user.strategyMobile') }}</span>
              <ElRadioGroup v-model="importStrategies.onMobile" :disabled="Boolean(importOutcome)">
                <ElRadio value="skip">{{ t('auth.user.strategySkip') }}</ElRadio>
                <ElRadio value="abort">{{ t('auth.user.strategyAbort') }}</ElRadio>
              </ElRadioGroup>
            </div>
          </div>
          <!-- 模板里没有密码 / 角色 / 状态：把系统怎么定这三样写在这里，免得填表人去找 -->
          <p v-if="importDefaultPassword" class="import-defaults">
            {{ t('auth.user.importDefaults', { password: importDefaultPassword }) }}
          </p>
        </section>

        <section v-if="importPreview" class="import-step">
          <h3 class="import-step__title">
            {{ t('auth.user.previewTitle') }}
            <span class="import-step__hint">{{ t('auth.user.previewHint') }}</span>
          </h3>

          <div class="import-summary">
            <span class="summary-chip">{{ t('auth.user.summaryTotal', { total: importPreview.summary.total }) }}</span>
            <span v-if="importPreview.summary.create" class="summary-chip is-create">
              {{ t('auth.user.summaryCreate', { count: importPreview.summary.create }) }}
            </span>
            <span v-if="importPreview.summary.username" class="summary-chip is-warn">
              {{ t('auth.user.summaryUsername', { count: importPreview.summary.username }) }}
            </span>
            <span v-if="importPreview.summary.email" class="summary-chip is-warn">
              {{ t('auth.user.summaryEmail', { count: importPreview.summary.email }) }}
            </span>
            <span v-if="importPreview.summary.mobile" class="summary-chip is-warn">
              {{ t('auth.user.summaryMobile', { count: importPreview.summary.mobile }) }}
            </span>
            <span v-if="importPreview.summary.error" class="summary-chip is-danger">
              {{ t('auth.user.summaryError', { count: importPreview.summary.error }) }}
            </span>
          </div>

          <p v-if="importIgnoredColumns.length" class="import-ignored">
            {{ t('auth.user.importIgnoredColumns', { columns: importIgnoredColumns.join('、') }) }}
          </p>

          <ElTable :data="importPreview.rows" size="small" border max-height="300" class="import-preview">
            <ElTableColumn :label="t('auth.user.rowNo')" width="66">
              <template #default="{ row }">{{ row.line }}</template>
            </ElTableColumn>
            <ElTableColumn :label="t('auth.user.username')" min-width="150">
              <template #default="{ row }">
                <div class="preview-account">
                  <span class="preview-name">{{ row.username || '—' }}</span>
                  <span v-if="row.errors.length" class="preview-error">{{ row.errors.join('；') }}</span>
                </div>
              </template>
            </ElTableColumn>
            <ElTableColumn :label="t('auth.user.nickname')" width="110">
              <template #default="{ row }">{{ row.nickname || '—' }}</template>
            </ElTableColumn>
            <ElTableColumn v-if="!isNarrow" :label="t('auth.user.position')" width="90">
              <template #default="{ row }">{{ row.position || '—' }}</template>
            </ElTableColumn>
            <ElTableColumn v-if="!isNarrow" :label="t('auth.user.salary')" width="150">
              <template #default="{ row }">
                <div class="salary-cell">
                  <span :class="{ muted: row.attendanceSalary === null }">
                    <em>{{ t('auth.user.attendanceSalaryShort') }}</em>
                    {{ salaryText(row.attendanceSalary) }}
                  </span>
                  <span :class="{ muted: row.actualSalary === null }">
                    <em>{{ t('auth.user.actualSalaryShort') }}</em>
                    {{ salaryText(row.actualSalary) }}
                  </span>
                </div>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isNarrow" :label="t('auth.user.bankInfo')" width="180">
              <template #default="{ row }">
                <span v-if="!row.bankName && !row.bankAccount && !row.bankCode" class="muted">—</span>
                <span v-else class="bank-cell">
                  <span>{{ row.bankName || '—' }}</span>
                  <span class="muted">
                    {{ [row.bankAccount, row.bankCode].filter(Boolean).join(' / ') }}
                  </span>
                </span>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isNarrow" :label="t('auth.user.idCard')" width="160">
              <template #default="{ row }">
                <span :class="{ muted: !row.idCard }">{{ row.idCard || '—' }}</span>
              </template>
            </ElTableColumn>
            <ElTableColumn v-if="!isNarrow" :label="t('auth.user.department')" width="120">
              <template #default="{ row }">
                <span :class="{ muted: !row.departmentName }">
                  {{ row.departmentName || t('auth.user.departmentNone') }}
                </span>
              </template>
            </ElTableColumn>
            <ElTableColumn :label="t('auth.user.previewAction')" width="90" align="center">
              <template #default="{ row }">
                <ElTag size="small" :type="ACTION_TAG[rowAction(row)].type" effect="plain">
                  {{ t(ACTION_TAG[rowAction(row)].label) }}
                </ElTag>
              </template>
            </ElTableColumn>
          </ElTable>

          <p v-if="importPreview.truncated" class="import-more">
            {{ t('auth.user.previewMore', { count: importPreview.truncated }) }}
          </p>
        </section>

        <!-- 导入结果：停止导入走的是回滚，这里只出现「真正写进去了」的那一次 -->
        <div
          v-if="importOutcome"
          ref="importResultRef"
          class="import-result"
          :class="{ 'is-warn': importOutcome.failed > 0 }"
        >
          <p class="import-result__title">{{ t('auth.user.importResult') }}</p>
          <p class="import-result__line">
            {{
              t('auth.user.importResultLine', {
                created: importOutcome.created,
                updated: importOutcome.updated,
                skipped: importOutcome.skipped,
                failed: importOutcome.failed,
              })
            }}
          </p>
          <ul v-if="importOutcome.failures.length" class="import-result__list">
            <li v-for="item in importOutcome.failures" :key="item.line">
              {{ t('auth.user.importFailureLine', { line: item.line, reason: item.reason }) }}
            </li>
          </ul>
        </div>
      </div>

      <template #footer>
        <ElButton @click="importVisible = false">
          {{ importOutcome ? t('auth.common.close') : t('auth.common.cancel') }}
        </ElButton>
        <ElButton
          v-if="!importOutcome"
          type="primary"
          :loading="importSubmitting"
          :disabled="!importPreview"
          @click="submitImport"
        >
          {{ t('auth.user.startImport') }}
        </ElButton>
      </template>
    </ElDrawer>
  </div>
</template>

<style scoped>
/* 整页加载遮罩：首屏列表还没回来时盖住整页（左树 + 右表），
   别让人对着一张像白纸的空页面猜「是不是卡了」。 */
.users-page {
  position: relative;
}

.users-loading {
  position: absolute;
  z-index: 12;
  inset: 0;
  display: grid;
  place-items: center;
  background: color-mix(in srgb, var(--bg) 86%, transparent);
  backdrop-filter: blur(2px);
  border-radius: calc(var(--nomi-radius, 12px) / 2 + 2px);
}

/* 左右两栏：左树定宽，右侧卡片吃掉剩余宽度。整页不滚，树和表格各自滚。 */
.users-layout {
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

.users-layout .page-content {
  flex: 1;
  min-width: 0;
}

@media (max-width: 980px) {
  .users-layout {
    flex-direction: column;
  }

  .dept-panel {
    width: 100%;
    flex: 0 0 auto;
    max-height: 220px;
  }
}

/* 新增/编辑弹窗：两列栅格，避免字段排成一长列需要滚动。 */
.user-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 16px;
}

.user-form-grid .span-2 {
  grid-column: 1 / -1;
}

/*
 * label 的 32px 行高正好和输入框对齐，本来居中就行；但校验失败时输入框下方会
 * 多出一行红字，居中会把这一行的 label 一起往下推，和旁边那列的标签错位。
 * 统一顶对齐，标签永远贴着输入框的顶边。
 */
.user-form-grid :deep(.el-form-item) {
  align-items: flex-start;
}

@media (max-width: 720px) {
  .user-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* 操作列是五个文字按钮，Element 默认的 12px 间距会把最后一个挤到第二行。 */
:deep(.el-table .el-button + .el-button) {
  margin-left: 8px;
}

/* 下拉触发器外面包了一层 .el-dropdown，相邻兄弟选择器管不到它，间距单独给。 */
.row-more-dropdown {
  margin-top: 0;
  margin-left: 8px;
  vertical-align: middle;
}

/*
 * 「更多」= 24px 圆形热区 + 三个圆点。
 * 圆点用 3.5px 的方块各自成圆，比字符「…」在各字体下的基线稳定得多。
 */
.row-more {
  display: inline-flex;
  width: 24px;
  height: 24px;
  align-items: center;
  justify-content: center;
  padding: 0;
  color: var(--el-color-primary);
  background: transparent;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
  transition: background-color 0.15s var(--ease, ease);
}

.row-more:hover,
.row-more:focus-visible {
  background: var(--nomi-hover);
  outline: none;
}

.more-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.more-dots i {
  display: block;
  width: 3.5px;
  height: 3.5px;
  background: currentColor;
  border-radius: 50%;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 14px;
  flex-wrap: wrap;
}

/* Element Plus 给相邻按钮塞了 margin-left:12px，会和 flex 的 gap 叠加成 22px。
   工具栏里统一清掉，间距只由 gap 决定。 */
.toolbar :deep(.el-button + .el-button) {
  margin-left: 0;
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

/* 右侧三个动作（导出 / 导入 / 新增）自成一组，吃掉剩余宽度贴到最右 */
.toolbar-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.toolbar-search {
  width: 220px;
}

.toolbar-status,
.toolbar-gender {
  width: 110px;
}

/* 项目名普遍比状态长，给宽一点；角色名和性别宽度接近。 */
.toolbar-dept {
  width: 160px;
}

.toolbar-role {
  width: 130px;
}

.batch-hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.6;
}

.batch-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  padding: 8px 12px;
  background: var(--nomi-hover);
  border-radius: 8px;
}

.batch-count {
  color: var(--fg-muted);
  font-size: 12px;
}

.user-cell {
  display: flex;
  align-items: center;
  gap: 10px;
}

.user-avatar {
  display: inline-flex;
  width: 30px;
  height: 30px;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  color: var(--el-color-primary);
  background: var(--nomi-hover);
  border-radius: 50%;
  font-size: 12px;
}

.user-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.user-name-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  overflow: hidden;
}

.user-name {
  overflow: hidden;
  font-weight: 550;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.user-account {
  overflow: hidden;
  color: var(--fg-muted);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.role-tag {
  margin-right: 4px;
}

.contact-cell {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.contact-mobile {
  color: var(--fg-muted);
  font-size: 12px;
}

.login-cell {
  display: flex;
  flex-direction: column;
}

.login-ip {
  color: var(--fg-muted);
  font-size: 12px;
}

.muted {
  color: var(--fg-muted);
}

.full {
  width: 100%;
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 14px;
}

@media (max-width: 640px) {
  .toolbar-search,
  .toolbar-status,
  .toolbar-gender,
  .toolbar-dept,
  .toolbar-role {
    width: 100%;
  }
}
.detail-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--nomi-border);
}

.detail-avatar {
  width: 44px;
  height: 44px;
  font-size: 16px;
}

.detail-identity {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
}

.detail-account {
  color: var(--fg-muted);
  font-size: 12px;
}

.detail-title {
  margin: 18px 0 10px;
  font-size: 13px;
  font-weight: 600;
}

.detail-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 16px;
  margin: 0;
}

.detail-list dt {
  color: var(--fg-muted);
  font-size: 12px;
}

.detail-line {
  display: block;
}

.detail-list dd {
  margin: 2px 0 0;
  font-size: 13px;
  word-break: break-all;
}

/* 涉密提示压在整个详情区底部，跨两列 */
.detail-note {
  grid-column: 1 / -1;
  padding-top: 8px;
  border-top: 1px dashed var(--border);
  color: var(--fg-muted);
  font-size: 12px;
}

/* 银行信息占两行：开户行在上、脱敏账号与行号在下，列宽固定时不互相挤压 */
.bank-cell {
  display: flex;
  flex-direction: column;
  line-height: 1.35;
}

/* 工资两行：小标签（考勤 / 实际）+ 金额，窄列里也能一眼分清哪个是哪个 */
.salary-cell {
  display: flex;
  flex-direction: column;
  line-height: 1.35;

  em {
    margin-right: 4px;
    color: var(--fg-muted);
    font-size: 12px;
    font-style: normal;
  }
}

/* 脱敏值 + 「查看完整」放一行，按钮不把行高撑开 */
.bank-line {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bank-reveal-hint {
  margin: 16px 0 0;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.5;
}

.detail-logs {
  display: flex;
  min-height: 60px;
  flex-direction: column;
  gap: 8px;
}

.detail-log {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 8px 10px;
  background: var(--nomi-hover);
  border-radius: 6px;
  font-size: 12px;
}

.detail-log-time {
  color: var(--fg-muted);
  white-space: nowrap;
}

.detail-log-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-log-ip {
  color: var(--fg-muted);
}

.assign-target {
  margin: 0 0 10px;
  font-size: 13px;
}

/* --- 导入抽屉 ---------------------------------------------------------------
 * 三段式：提示条 / 步骤 1 上传 / 步骤 2 策略（+ 预览结论）。
 * 抽屉内部自己滚，底部按钮固定 —— 预览表一长，按钮不该被推出屏幕。
 */
.nomi-import-drawer :deep(.el-drawer__header) {
  margin-bottom: 0;
  padding: 16px 20px;
  border-bottom: 1px solid var(--nomi-border);
  color: var(--fg);
  font-weight: 600;
}

.nomi-import-drawer :deep(.el-drawer__body) {
  padding: 16px 20px;
}

.nomi-import-drawer :deep(.el-drawer__footer) {
  padding: 12px 20px;
  border-top: 1px solid var(--nomi-border);
}

.import-body {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.import-tip {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  background: color-mix(in srgb, var(--el-color-primary) 8%, transparent);
  border-radius: 8px;
}

.import-tip__text {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--fg);
  font-size: 13px;
  line-height: 1.6;
}

.import-step__title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 10px;
  font-size: 13px;
  font-weight: 600;
}

.import-step__no {
  display: inline-flex;
  width: 18px;
  height: 18px;
  align-items: center;
  justify-content: center;
  background: var(--el-color-primary);
  border-radius: 50%;
  color: #fff;
  font-size: 11px;
  line-height: 1;
}

.import-step__hint {
  margin-left: auto;
  color: var(--fg-muted);
  font-size: 12px;
  font-weight: 400;
}

.import-upload {
  display: block;
}

.import-upload :deep(.el-upload) {
  display: block;
  width: 100%;
}

.import-upload :deep(.el-upload-dragger) {
  width: 100%;
  padding: 20px 16px;
  background: var(--nomi-card);
  border: 1px dashed var(--nomi-border);
  border-radius: 10px;
  transition: border-color 0.15s var(--ease, ease);
}

.import-upload :deep(.el-upload-dragger:hover) {
  border-color: var(--el-color-primary);
}

.upload-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}

.upload-icon {
  width: 34px;
  height: 34px;
  fill: none;
  stroke: var(--el-color-primary);
  stroke-width: 2.2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.upload-text {
  margin: 4px 0 0;
  color: var(--fg);
  font-size: 13px;
}

.upload-sub {
  margin: 0;
  color: var(--fg-muted);
  font-size: 12px;
}

.import-file {
  display: flex;
  min-height: 54px;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  background: var(--nomi-card);
  border: 1px solid var(--nomi-border);
  border-radius: 10px;
}

.import-file__badge {
  padding: 3px 6px;
  background: var(--nomi-hover);
  border-radius: 4px;
  color: var(--el-color-success);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.4px;
}

.import-file__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.strategy-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.strategy-row {
  display: flex;
  min-height: 32px;
  align-items: center;
  gap: 12px;
}

.strategy-label {
  width: 84px;
  flex: 0 0 84px;
  color: var(--fg-muted);
  font-size: 13px;
}

/* Element 默认给相邻 radio 30px 间距，四行叠起来会显得松垮 */
.strategy-row :deep(.el-radio) {
  margin-right: 16px;
}

.import-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}

.summary-chip {
  padding: 3px 9px;
  background: var(--nomi-hover);
  border-radius: 999px;
  color: var(--fg-muted);
  font-size: 12px;
}

.summary-chip.is-create {
  background: color-mix(in srgb, var(--el-color-success) 14%, transparent);
  color: var(--el-color-success);
}

.summary-chip.is-warn {
  background: color-mix(in srgb, var(--el-color-warning) 16%, transparent);
  color: var(--el-color-warning);
}

.summary-chip.is-danger {
  background: color-mix(in srgb, var(--el-color-danger) 14%, transparent);
  color: var(--el-color-danger);
}

.preview-account {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.preview-name {
  font-weight: 550;
}

.preview-error {
  color: var(--el-color-danger);
  font-size: 11px;
  line-height: 1.4;
}

.import-more {
  margin: 8px 0 0;
  color: var(--fg-muted);
  font-size: 12px;
}

/* 新建账号的固定默认值：不是可选项，所以用说明文字而不是表单控件 */
.import-defaults {
  margin: 10px 0 0;
  padding: 8px 12px;
  background: var(--nomi-hover);
  border-radius: 8px;
  color: var(--fg-muted);
  font-size: 12px;
  line-height: 1.7;
}

/* 老模板里的密码 / 角色 / 状态列不会生效，必须显眼地说出来 */
.import-ignored {
  margin: 0 0 10px;
  padding: 8px 12px;
  background: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
  border-radius: 8px;
  color: var(--el-color-warning-dark-2);
  font-size: 12px;
  line-height: 1.7;
}

.import-result {
  padding: 12px 14px;
  background: color-mix(in srgb, var(--el-color-success) 10%, transparent);
  border-radius: 8px;
}

.import-result.is-warn {
  background: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
}

.import-result__title {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 600;
}

.import-result__line {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
}

.import-result__list {
  max-height: 140px;
  margin: 8px 0 0;
  padding-left: 18px;
  overflow: auto;
  color: var(--el-color-danger);
  font-size: 12px;
  line-height: 1.7;
}

@media (max-width: 640px) {
  .toolbar-tools {
    width: 100%;
    margin-left: 0;
  }

  .toolbar-tools .el-button {
    flex: 1;
  }

  .strategy-row {
    flex-wrap: wrap;
    gap: 4px 12px;
  }

  .strategy-label {
    width: 100%;
    flex-basis: 100%;
  }
}
</style>

<style>
/*
 * 行内「更多」下拉的菜单由 el-popper teleport 到 body，scoped 选择器够不到，
 * 这里用 popper-class 兜住唯一需要改的一条：删除项永远是危险色。
 */
.user-row-more-menu .is-danger {
  color: var(--el-color-danger);
}

.user-row-more-menu .is-danger:hover,
.user-row-more-menu .is-danger:focus {
  color: var(--el-color-danger);
  background: var(--el-color-danger-light-9);
}
</style>
