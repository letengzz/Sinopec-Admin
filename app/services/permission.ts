/**
 * 角色 / 权限节点相关的接口封装。
 *
 * 全部走 `apiFetch`：它负责 token 注入、409 续期重放、303 回登录页，
 * 所以这里的每个函数都只有「一行 URL + 一行类型」。
 */
import { apiFetch } from '../utils/request';
import type {
  AdminLogItem,
  AdminRule,
  DepartmentItem,
  InitPayload,
  LoginPayload,
  LoginResult,
  NoticeItem,
  PositionDepartmentItem,
  PositionItem,
  RoleItem,
  SpreadsheetFile,
  UserImportResult,
  UserImportStrategies,
  UserListResult,
} from '../types/permission';

// --- 身份 --------------------------------------------------------------------

export function loginAdmin(payload: LoginPayload): Promise<LoginResult> {
  return apiFetch<LoginResult>('/api/admin/login', { method: 'POST', body: payload });
}

export function logoutAdmin(refreshToken: string): Promise<boolean> {
  return apiFetch<boolean>('/api/admin/logout', {
    method: 'POST',
    body: refreshToken ? { refreshToken } : {},
  });
}

export function fetchInit(): Promise<InitPayload> {
  return apiFetch<InitPayload>('/api/admin/init');
}

// --- 角色 --------------------------------------------------------------------

export interface RoleListResult {
  list: RoleItem[];
  total: number;
  super: boolean;
}

export function fetchRoles(): Promise<RoleListResult> {
  return apiFetch<RoleListResult>('/api/admin/roles/list');
}

/** 账号表单 / 分配角色弹窗用的角色下拉：只要 id + 名字，且已按「可分配」过滤。 */
export interface AssignableRole {
  id: number;
  name: string;
  pid: number;
}

export function fetchAssignableRoles(): Promise<{ list: AssignableRole[]; total: number }> {
  return apiFetch<{ list: AssignableRole[]; total: number }>('/api/admin/roles/assignable');
}

export interface RolePayload {
  id?: number;
  name: string;
  /** 角色编码：字母/数字/下划线/中划线，全库唯一 */
  code: string;
  pid: number;
  status: number;
  rules: number[];
}

export function addRole(payload: RolePayload): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/roles/add', { method: 'POST', body: payload });
}

export function editRole(payload: RolePayload & { id: number }): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/roles/edit', { method: 'POST', body: payload });
}

export function deleteRole(id: number): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/roles/del', { method: 'POST', body: { id } });
}

/** 给角色批量加人 / 从角色批量移除。返回真正受影响的行数。 */
export function changeRoleUsers(
  roleId: number,
  userIds: number[],
  action: 'add' | 'remove',
): Promise<{ affected: number }> {
  return apiFetch<{ affected: number }>('/api/admin/roles/users', {
    method: 'POST',
    body: { id: roleId, userIds, action },
  });
}

// --- 部门 --------------------------------------------------------------------

export interface DepartmentListResult {
  list: DepartmentItem[];
  total: number;
}

export function fetchDepartments(): Promise<DepartmentListResult> {
  return apiFetch<DepartmentListResult>('/api/admin/departments/list');
}

export interface DepartmentPayload {
  id?: number;
  name: string;
  pid: number;
  leader: string;
  phone: string;
  weigh: number;
  status: number;
}

export function addDepartment(payload: DepartmentPayload): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/departments/add', { method: 'POST', body: payload });
}

export function editDepartment(
  payload: DepartmentPayload & { id: number },
): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/departments/edit', { method: 'POST', body: payload });
}

export function deleteDepartment(id: number): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/departments/del', { method: 'POST', body: { id } });
}

// --- 职位 --------------------------------------------------------------------

export interface PositionListResult {
  list: PositionItem[];
  total: number;
}

/** 左侧树：可见项目 + 祖先项目（`inScope=false` 只用于显示层级）。 */
export function fetchPositionDepartments(): Promise<{
  list: PositionDepartmentItem[];
  total: number;
}> {
  return apiFetch<{ list: PositionDepartmentItem[]; total: number }>(
    '/api/admin/positions/tree',
  );
}

export function fetchPositions(departmentId: number): Promise<PositionListResult> {
  return apiFetch<PositionListResult>('/api/admin/positions/list', {
    query: { departmentId },
  });
}

/**
 * 用户表单的职位下拉：一次取多个项目下的启用职位（按项目分组渲染）。
 *
 * 走 `options` 而不是 `list`：后者要 `system/position/index`，只管账号的人会 401。
 */
export function fetchPositionOptions(departmentIds: number[]): Promise<PositionListResult> {
  return apiFetch<PositionListResult>('/api/admin/positions/options', {
    query: { departmentIds: departmentIds.join(',') },
  });
}

export interface PositionPayload {
  id?: number;
  name: string;
  departmentId: number;
  weigh: number;
  status: number;
}

export function addPosition(payload: PositionPayload): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/positions/add', { method: 'POST', body: payload });
}

export function editPosition(
  payload: PositionPayload & { id: number },
): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/positions/edit', { method: 'POST', body: payload });
}

export function deletePosition(id: number): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/positions/del', { method: 'POST', body: { id } });
}

// --- 账号 --------------------------------------------------------------------

/** 用 type 而不是 interface：apiFetch 的 query 要求可赋给 Record<string, unknown>。 */
export type UserListQuery = {
  page?: number;
  limit?: number;
  keyword?: string;
  status?: string;
  /** 性别：unknown / male / female，空 = 不限 */
  gender?: string;
  /** 部门 id（含子部门），0 / 不传 = 不限 */
  departmentId?: number;
  /** 角色 id（角色管理右侧「角色用户」用） */
  roleId?: number;
  /** 排除该角色的成员（「分配用户」弹窗里挑还没加入的人） */
  excludeRoleId?: number;
  /** 排除当前登录账号 */
  excludeSelf?: boolean;
};

export function fetchUsers(query: UserListQuery = {}): Promise<UserListResult> {
  return apiFetch<UserListResult>('/api/admin/users/list', { query });
}

export interface UserPayload {
  id?: number;
  username?: string;
  password?: string;
  nickname: string;
  /** 职位，可为空，最多 50 个字符 */
  position: string;
  /**
   * 考勤工资 / 实际工资（元）。
   * 省略 = 不修改（局部编辑用），传 null = 清空；最多两位小数。
   */
  attendanceSalary?: number | null;
  actualSalary?: number | null;
  /** 离职日期 YYYY-MM-DD；省略 = 不修改，空串 = 恢复在职 */
  resignDate?: string;
  /**
   * 开户行名称 / 工资银行账号 / 银行行号。
   * 省略 = 不修改（局部编辑用），传空串 = 清空；完整值只由「查看完整」接口返回。
   */
  bankName?: string;
  bankAccount?: string;
  bankCode?: string;
  email: string;
  mobile: string;
  /** 身份证号：钉钉考勤导入按「姓名 + 身份证号」匹配账号，可为空 */
  idCard?: string;
  motto: string;
  /** unknown 保密 / male 男 / female 女 */
  gender: string;
  status: string;
  /** 主项目：取 departmentIds 的第一项，兼容只传 departmentId 的老调用方 */
  departmentId: number;
  /** 选中的项目 id，可多选；空数组 = 未分配 */
  departmentIds: number[];
  /** 角色 id 列表，至少一个 */
  roles: number[];
}

/** 完整银行信息：仅在「查看完整」与编辑弹窗里按需取，接口会记操作日志。 */
export interface UserBankInfo {
  bankName: string;
  bankAccount: string;
  bankCode: string;
  /** 身份证号：与银行资料同属涉密信息，只在查看/编辑时按需取 */
  idCard: string;
}

export function fetchUserBankInfo(id: number): Promise<UserBankInfo> {
  return apiFetch<UserBankInfo>('/api/admin/users/bank', { method: 'POST', body: { id } });
}

export function addUser(payload: UserPayload): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/users/add', { method: 'POST', body: payload });
}

export function editUser(payload: UserPayload & { id: number }): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/users/edit', { method: 'POST', body: payload });
}

/**
 * 分配角色：只改角色归属，不动账号其它资料。
 * 独立接口对应独立权限节点（`system/user/assignRole`），不比编辑接口权限高。
 */
export function assignUserRoles(id: number, roles: number[]): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/users/roles', {
    method: 'POST',
    body: { id, roles },
  });
}

/** 分配项目：只改项目归属（空数组 = 未分配）。 */
export function assignUserDepartments(
  id: number,
  departmentIds: number[],
): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/users/departments', {
    method: 'POST',
    body: { id, departmentIds },
  });
}

/**
 * 批量分配方式：`replace` 覆盖成新选的，`append` 在原有基础上追加。
 * 追加时老值排在前面 —— 项目顺序就是「谁是主项目」，追加不该改人的主项目。
 */
export type AssignMode = 'replace' | 'append';

/** 批量改角色：覆盖或追加，返回实际改动的账号数。 */
export function batchAssignUserRoles(
  ids: number[],
  roles: number[],
  mode: AssignMode,
): Promise<{ updated: number }> {
  return apiFetch<{ updated: number }>('/api/admin/users/roles', {
    method: 'POST',
    body: { ids, roles, mode },
  });
}

/** 批量改项目：覆盖或追加，返回实际改动的账号数。 */
export function batchAssignUserDepartments(
  ids: number[],
  departmentIds: number[],
  mode: AssignMode,
): Promise<{ updated: number }> {
  return apiFetch<{ updated: number }>('/api/admin/users/departments', {
    method: 'POST',
    body: { ids, departmentIds, mode },
  });
}

export function deleteUsers(ids: number[]): Promise<{ deleted: number }> {
  return apiFetch<{ deleted: number }>('/api/admin/users/del', { method: 'POST', body: { ids } });
}

export function setUsersStatus(ids: number[], status: 'enable' | 'disable'): Promise<{ updated: number }> {
  return apiFetch<{ updated: number }>('/api/admin/users/status', {
    method: 'POST',
    body: { ids, status },
  });
}

export function resetUserPassword(id: number, password: string): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/users/reset-password', {
    method: 'POST',
    body: { id, password },
  });
}

/**
 * 导出账号：与列表同一套筛选条件。
 *
 * 服务端回 base64（见 export.get.ts 的注释），这里只负责拿到文件本身，
 * 落盘交给页面 —— 页面知道当前该叫什么名字。
 */
export function exportUsers(query: UserListQuery = {}): Promise<SpreadsheetFile> {
  return apiFetch<SpreadsheetFile>('/api/admin/users/export', { query });
}

/** 下载导入模板：列顺序与解析器共用服务端的同一份定义。 */
export function fetchUserImportTemplate(): Promise<SpreadsheetFile> {
  return apiFetch<SpreadsheetFile>('/api/admin/users/import-template');
}

/**
 * 导入账号。mode=parse 只解析出预览，mode=commit 才真正写库。
 *
 * 每次都用同一个 File 重新上传：服务端重新解析一遍，前端不需要（也不应该）
 * 把「我解析出来的行」回传上去 —— 那样等于把校验权交给了浏览器。
 */
export function importUsers(
  file: File,
  mode: 'parse' | 'commit',
  strategies: UserImportStrategies,
): Promise<UserImportResult> {
  const form = new FormData();
  form.append('file', file);
  form.append('mode', mode);
  form.append('onUsername', strategies.onUsername);
  form.append('onEmail', strategies.onEmail);
  form.append('onMobile', strategies.onMobile);
  return apiFetch<UserImportResult>('/api/admin/users/import', { method: 'POST', body: form });
}

// --- 规则节点 --------------------------------------------------------------

export interface RuleListResult {
  list: AdminRule[];
  tree: AdminRule[];
  total: number;
  super: boolean;
  enabled: AdminRule[];
}

export function fetchRules(): Promise<RuleListResult> {
  return apiFetch<RuleListResult>('/api/admin/rules/list');
}

export interface RulePayload {
  id?: number;
  pid: number;
  type: string;
  title: string;
  name: string;
  path: string;
  icon: string;
  menu_type?: string;
  url?: string;
  component?: string;
  keepalive?: number;
  remark?: string;
  weigh: number;
  status: number;
}

export function addRule(payload: RulePayload): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/rules/add', { method: 'POST', body: payload });
}

export function editRule(payload: RulePayload & { id: number }): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/rules/edit', { method: 'POST', body: payload });
}

export function deleteRule(id: number): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/rules/del', { method: 'POST', body: { id } });
}

export function sortRules(weights: Array<{ id: number; weigh: number }>): Promise<{ updated: number }> {
  return apiFetch<{ updated: number }>('/api/admin/rules/sortable', {
    method: 'POST',
    body: { weights },
  });
}

// --- 日志 ------------------------------------------------------------------

export interface LogListResult {
  list: AdminLogItem[];
  total: number;
  page: number;
  limit: number;
}

export function fetchLogs(query: {
  page?: number;
  limit?: number;
  keyword?: string;
  /** 只看某个账号的日志（用户管理「详情」抽屉用） */
  userId?: number;
}): Promise<LogListResult> {
  return apiFetch<LogListResult>('/api/admin/logs/list', { query });
}

// --- 通知公告 ----------------------------------------------------------------

export interface NoticeListResult {
  list: NoticeItem[];
  total: number;
}

export interface NoticeQuery {
  keyword?: string;
  category?: string;
  /** 1 启用 / 0 停用 */
  status?: number;
  /** true 已发布 / false 定时中 */
  published?: boolean;
}

export function fetchNotices(query: NoticeQuery = {}): Promise<NoticeListResult> {
  return apiFetch<NoticeListResult>('/api/admin/notices/list', {
    query: query as Record<string, unknown>,
  });
}

/** 新建或编辑共用的载荷；带 id 即编辑。 */
export interface NoticePayload {
  id?: number;
  title: string;
  category: string;
  content: string;
  /** 秒级时间戳，0 = 立即发布 */
  publishTime: number;
  isTop: number;
  notifyMethod: string;
  notifyScope: string;
  scopeIds: number[];
  status: number;
}

export function addNotice(payload: NoticePayload): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/notices/add', { method: 'POST', body: payload });
}

export function editNotice(payload: NoticePayload): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/notices/edit', { method: 'POST', body: payload });
}

export function deleteNotice(id: number): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/notices/del', { method: 'POST', body: { id } });
}

/** 铃铛抽屉：当前账号可见的已发布公告（无需权限节点，已登录即可）。 */
export function fetchMyNotices(): Promise<NoticeListResult> {
  return apiFetch<NoticeListResult>('/api/notices');
}

/** 铃铛点标题进详情：按 id 取一条可见公告（服务端做范围/发布态校验）。 */
export function fetchNoticeById(id: number): Promise<NoticeItem> {
  return apiFetch<NoticeItem>(`/api/notices/${id}`);
}

/** 管理端编辑页回填：按 id 取单条（含定时中/停发的公告，需编辑权限）。 */
export function fetchNoticeForEdit(id: number): Promise<NoticeItem> {
  return apiFetch<NoticeItem>(`/api/admin/notices/${id}`);
}

/** 富文本图片上传：走公告编辑权限，落到站点 uploads，返回可公开读取的地址。 */
export function uploadNoticeImage(file: File): Promise<{ url: string }> {
  const form = new FormData();
  form.append('file', file);
  return apiFetch<{ url: string }>('/api/admin/notices/upload', { method: 'POST', body: form });
}
