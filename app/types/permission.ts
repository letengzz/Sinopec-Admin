/** 权限系统前后端共用的形状。字段名与服务端返回保持一致，改一处两边一起改。 */

/** 服务端统一响应外壳：HTTP 恒为 200，结论看 code（200/0/303/409/401）。 */
export interface ApiEnvelope<T = unknown> {
  code: number;
  msg: string;
  data: T;
  time?: number;
}

export type RuleType = 'menu_dir' | 'menu' | 'button';

/** 服务端下发的菜单树节点（`buildMenuTree` 的产物）。 */
export interface MenuNode {
  id: number;
  name: string;
  title: string;
  path: string;
  icon: string;
  type: RuleType;
  keepalive: number;
  children: MenuNode[];
}

/** 规则管理页用的扁平/树节点（`buildRuleTree` 的产物）。 */
export interface AdminRule extends MenuNode {
  pid: number;
  menu_type: string;
  url: string;
  component: string;
  extend: string;
  remark: string;
  weigh: number;
  status: number;
  children: AdminRule[];
}

export interface AdminRoleBrief {
  id: number;
  name: string;
}

export interface AdminInfo {
  id: number;
  username: string;
  nickname: string;
  avatar: string;
  email: string;
  mobile: string;
  motto: string;
  status: string;
  lastLoginTime: number;
  lastLoginIp: string;
  /** 只用于 UI（比如显示「超管」标记），**不是权限依据** */
  super: boolean;
  /**
   * 还在用初始 / 重置口令。为 true 时后台只放行「个人中心」，
   * 由路由守卫与接口 428 双重保证 —— 前端这层是为了别把人弹到首页死循环。
   */
  mustChangePassword: boolean;
  /** 所属部门：前端只用来提示数据范围与设置表单默认值，真正的边界在服务端 */
  departmentId: number;
  rules: string[];
  /** 当前账号的角色（一个人可以有多个） */
  roles: AdminRoleBrief[];
}

export interface InitPayload {
  adminInfo: AdminInfo;
  menus: MenuNode[];
  /** 路由 path → 该页面可用的动作名（如 `add` / `edit` / `del`） */
  authNode: Record<string, string[]>;
  /** 有权节点的完整名称，供 `can('system/role/add')` 使用 */
  authNames: string[];
}

export interface LoginPayload {
  userName: string;
  password: string;
  keepLogin?: boolean;
}

export interface LoginResult {
  token: string;
  refreshToken: string;
  expireTime: number;
  refreshExpireTime: number;
  adminInfo: Omit<AdminInfo, 'super' | 'rules' | 'roles'>;
}

export interface RoleItem {
  id: number;
  pid: number;
  name: string;
  code: string;
  rules: number[];
  isSuper: boolean;
  status: number;
  memberCount: number;
  assignable: boolean;
  /** 能否分配给账号：比 assignable 宽一档，最小角色（普通用户）始终可以分配 */
  userAssignable: boolean;
  createTime: number;
  updateTime: number;
}

export interface DepartmentItem {
  id: number;
  pid: number;
  name: string;
  leader: string;
  phone: string;
  weigh: number;
  status: number;
  /** 直属成员数 */
  userCount: number;
  createTime: number;
  updateTime: number;
}

/** 部门树节点（前端按 pid 拼出来，只用于树形展示）。 */
export interface DepartmentNode extends DepartmentItem {
  children: DepartmentNode[];
}

/** 职位：挂在某个项目下的岗位字典，同一项目内名称唯一。 */
export interface PositionItem {
  id: number;
  departmentId: number;
  name: string;
  weigh: number;
  status: number;
  createTime: number;
  updateTime: number;
}

/**
 * 职位管理左侧的项目节点。
 *
 * `inScope=false` 的是**祖先项目**：为了让「架设队的管理员」看得见自己在
 * 石家庄炼化下面，服务端把上级也带回来了，但只用于显示层级，不能选、不能改。
 */
export interface PositionDepartmentItem {
  id: number;
  pid: number;
  name: string;
  weigh: number;
  status: number;
  inScope: boolean;
  /** 直属职位数；祖先节点不统计 */
  positionCount: number;
}

export interface PositionDepartmentNode extends PositionDepartmentItem {
  children: PositionDepartmentNode[];
}

export interface AdminLogItem {
  id: number;
  user_id: number;
  username: string;
  url: string;
  title: string;
  data: string | null;
  ip: string;
  useragent: string;
  create_time: number;
}

/**
 * 账号。一个账号 = 一个部门 + 一组角色，没有「类型」。
 *
 * `roles / isSuper / operable` 都是服务端算好下发的：前端只负责展示，
 * 不自己推导「这个人能不能被编辑」这件事。
 */
export interface UserItem {
  id: number;
  username: string;
  /** 主项目：数据范围按它判定 */
  departmentId: number;
  /** 全部项目 id（主项目排第一） */
  departmentIds: number[];
  /** 全部项目名称，按展示顺序拼接 */
  departmentName: string;
  nickname: string;
  /** 职位，未填 = 空串 */
  position: string;
  /** 考勤工资（元），未填 = null（与 0 元区分） */
  attendanceSalary: number | null;
  /** 实际工资（元/日），未填 = null */
  actualSalary: number | null;
  /** 扣除工资（元/月，固定），未填 = null；工资设置弹窗里维护 */
  deductionSalary?: number | null;
  /** 离职日期 YYYY-MM-DD；空串 = 在职 */
  resignDate: string;
  /** 开户行名称（明文展示，用于辨认工资卡）/ 工资银行账号、银行行号（**只返回脱敏值**），未填 = 空串 */
  bankName: string;
  bankAccount: string;
  bankCode: string;
  avatar: string;
  email: string;
  mobile: string;
  /** 身份证号：**列表只返回脱敏值**，完整值需走查看接口，未填 = 空串 */
  idCard?: string;
  motto: string;
  /** unknown 保密 / male 男 / female 女 */
  gender: string;
  status: string;
  loginFailure: number;
  lastLoginTime: number;
  lastLoginIp: string;
  createTime: number;
  roles: AdminRoleBrief[];
  isSuper: boolean;
  /** 服务端算好的「我能不能动他」，前端照抄 */
  operable: boolean;
  self: boolean;
}

export interface UserListResult {
  list: UserItem[];
  /** 当前筛选命中的条数 */
  total: number;
  /** 当前登录人可见范围内的账号总数（无筛选）：部门树根节点显示它 */
  allTotal: number;
  page: number;
  limit: number;
}

// --- 账号导入 / 导出 ---------------------------------------------------------

/** 服务端生成的表格文件：base64 是为了让下载也走统一信封（见 export.get.ts）。 */
export interface SpreadsheetFile {
  fileName: string;
  mime: string;
  base64: string;
  /** 导出的总条数（模板接口不返回） */
  total?: number;
  /** 是否因为超过上限被截断 */
  truncated?: boolean;
}

export type UsernameStrategy = 'update' | 'skip' | 'abort';
export type ConflictStrategy = 'skip' | 'abort';

export interface UserImportStrategies {
  /** 账号已存在：修改数据 / 跳过该行 / 停止导入 */
  onUsername: UsernameStrategy;
  /** 邮箱已存在：跳过该行 / 停止导入 */
  onEmail: ConflictStrategy;
  /** 手机已存在：跳过该行 / 停止导入 */
  onMobile: ConflictStrategy;
}

export interface UserImportPreviewRow {
  line: number;
  username: string;
  nickname: string;
  /** 身份证号，服务端已脱敏 */
  idCard: string;
  position: string;
  /** 考勤工资 / 实际工资（元），null = 表格里留空（这次不改） */
  attendanceSalary: number | null;
  actualSalary: number | null;
  bankName: string;
  bankAccount: string;
  bankCode: string;
  email: string;
  mobile: string;
  gender: string;
  departmentName: string;
  conflicts: { username: boolean; email: boolean; mobile: boolean };
  /** 阻断性问题：这一行一定会失败，与策略无关 */
  errors: string[];
}

export interface UserImportPreview {
  total: number;
  summary: {
    total: number;
    create: number;
    username: number;
    email: number;
    mobile: number;
    error: number;
  };
  rows: UserImportPreviewRow[];
  /** 预览被截掉的条数（服务端只回前 100 行） */
  truncated: number;
}

export interface UserImportOutcome {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  aborted: boolean;
  abortedLine: number;
  abortedReason: string;
  failures: Array<{ line: number; reason: string }>;
}

export interface UserImportResult {
  mode: 'parse' | 'commit';
  fileName: string;
  strategies: UserImportStrategies;
  preview: UserImportPreview;
  /** 文件里存在但已不生效的列（密码 / 角色 / 状态），要在界面上提示 */
  ignoredColumns: string[];
  /** 新建账号统一使用的初始口令，导入后需要告知用户 */
  defaultPassword: string;
  /** 只有 commit 才返回 */
  outcome?: UserImportOutcome;
}


/** 通知公告。枚举值与服务端 notice-service.ts 保持一致。 */
export type NoticeCategory = 'notice' | 'bulletin' | 'activity';
export type NoticeMethod = 'internal' | 'email' | 'sms';
export type NoticeScope = 'all' | 'department' | 'role';

export interface NoticeItem {
  id: number;
  title: string;
  category: NoticeCategory;
  content: string;
  /** 定时发布时间（秒），0 = 立即发布 */
  publishTime: number;
  isTop: number;
  notifyMethod: NoticeMethod;
  notifyScope: NoticeScope;
  scopeIds: number[];
  status: number;
  creatorId: number;
  creatorName: string;
  createTime: number;
  updateTime: number;
  /** 是否已到发布时间 */
  published: boolean;
}
