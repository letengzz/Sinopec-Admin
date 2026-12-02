/**
 * 账号服务。
 *
 * 一个账号 = 一个部门 + 一组角色。**没有「账号类型」**：能不能进后台、能看什么，
 * 全部由角色决定。这也是为什么这里的每个写操作都要先回答三个问题：
 *
 *   1. 目标存在吗？
 *   2. 我看得见他吗（部门数据范围：非超管只看本部门及子部门）？
 *   3. 我动得了他吗（`operable`：对方权限 ≤ 我，超管只有超管能动）？
 *   4. 这一改会不会把我自己或系统锁死（不能删/停用自己、不能降级最后一个超管）？
 *
 * 「登录态立即失效」也在这里：停用、改密、删除都会清 token，否则要等 token 过期。
 */
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import {
  assertDepartmentAssignable,
  collectDepartmentIds,
  userDepartmentScopeCondition,
  isDepartmentVisible,
  isUserVisible,
  resolveDepartmentScope,
  userScopeCondition,
  type DepartmentScope,
} from './department-scope';
import { primaryDepartmentSql, syncUserDepartments } from './user-department';
import { canAssignRole, isFloorRole, listRoleRows } from './role-service';
import { hashPassword, PASSWORD_MIN_LENGTH } from './password';
import { parseRules, ruleIdsToNumbers, type AdminContext } from './rbac';
import { nowSeconds, TOKEN_TYPE_ADMIN, TOKEN_TYPE_ADMIN_REFRESH } from './token';
import {
  decryptSecret,
  decryptSecretSafe,
  encryptSecret,
  isEncryptedSecret,
} from '../security/secret-crypto';

export const GENDERS = ['unknown', 'male', 'female'] as const;
export type Gender = (typeof GENDERS)[number];

/** 认不出来的值一律归到「保密」，不让脏数据把界面搞出空白头像以外的怪状态。 */
export function normalizeGender(value: unknown): Gender {
  return typeof value === 'string' && (GENDERS as readonly string[]).includes(value)
    ? (value as Gender)
    : 'unknown';
}

const USERNAME_MIN = 3;
const USERNAME_MAX = 20;
const USERNAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MOBILE_PATTERN = /^[0-9+\-() ]{5,20}$/;
/** 18 位身份证号：前 17 位数字，最后一位数字或 X（统一大写后存）。 */
/** 身份证号：18 位，最后一位可为 X。导入与单条编辑共用这一条规则。 */
export const ID_CARD_PATTERN = /^\d{17}[\dX]$/;
const MAX_BATCH = 100;

interface UserDbRow extends RowDataPacket {
  id: number;
  username: string;
  department_id: number;
  nickname: string;
  position: string;
  /** 考勤工资（元）：decimal(12,2)，未填写 = NULL */
  attendance_salary: string | null;
  /** 实际工资（元）：decimal(12,2)，未填写 = NULL */
  actual_salary: string | null;
  /** 离职日期 YYYY-MM-DD，空串 = 在职 */
  resign_date: string;
  bank_name: string;
  bank_account: string;
  bank_code: string;
  avatar: string;
  email: string;
  mobile: string;
  /** 身份证号：钉钉考勤导入按「姓名 + 身份证号」匹配账号 */
  id_card: string;
  motto: string;
  gender: string;
  status: string;
  login_failure: number;
  last_login_time: number;
  last_login_ip: string;
  create_time: number;
}

/**
 * 账号身上的一条角色授权（`user_role` JOIN `role` 的结果）。
 *
 * 导出成公共类型是为了让「能不能操作这个账号」的判定能被单测直接喂数据 ——
 * 这段逻辑踩过一次坑（最小角色让部门管理员成了只读），值得钉死。
 */
export interface AccountAccessRow {
  name: string;
  /** 角色编码，老库可能为空 */
  code?: string | null;
  rules: string | null;
  /** 1 = 启用；停用角色不算数（超管判断会看它） */
  status: number;
}

interface AccessRow extends AccountAccessRow, RowDataPacket {
  user_id: number;
  role_id: number;
}

export interface UserRoleBrief {
  id: number;
  name: string;
}

/**
 * 涉密字段与「密文用途标记」的对应关系。
 *
 * 标记会作为 AAD 参与认证：库里的密文被挪到别的列（比如把身份证粘到账号上）
 * 就解不开。集中放在这里，读写两侧不可能用错。
 */
export const SECRET_FIELDS = {
  bankName: 'user.bank_name',
  bankAccount: 'user.bank_account',
  bankCode: 'user.bank_code',
  idCard: 'user.id_card',
} as const;

/**
 * 银行账号脱敏：只留后 4 位，长度本身也不暴露。
 * `6222021234567890123` → `**** **** **** 0123`
 */
export function maskBankAccount(value: string): string {
  const text = value.trim();
  if (!text) return '';
  if (text.length <= 4) return '****';
  return `**** **** **** ${text.slice(-4)}`;
}

/** 银行行号脱敏：同样只留后 4 位（`102100099996` → `********9996`）。 */
export function maskBankCode(value: string): string {
  const text = value.trim();
  if (!text) return '';
  if (text.length <= 4) return '****';
  return `${'*'.repeat(Math.min(8, text.length - 4))}${text.slice(-4)}`;
}

/**
 * 身份证号脱敏：保留前 6 位（地区码）和后 4 位，中间固定 8 个星。
 *
 * 前 6 位本身不足以定位到人，但能让核对的人确认「是不是同一个人」；
 * 出生日期段整段隐去 —— 那是身份证里最有价值的部分。
 */
export function maskIdCard(value: string): string {
  const text = value.trim();
  if (!text) return '';
  if (text.length < 10) return '****';
  return `${text.slice(0, 6)}********${text.slice(-4)}`;
}

/**
 * 金额上限：decimal(12,2) 能放下的最大值。
 *
 * 定在这个数量级不是为了「有人真拿十亿」，而是为了让越界值在入参处就被拒绝，
 * 而不是等 MySQL 抛 `Out of range value`——那种报错对填表的人毫无意义。
 */
export const MAX_SALARY = 9999999999.99;

/**
 * 金额入参：`undefined` = 不改，`null` / 空串 = 清空，数字 = 按值写入。
 *
 * 只留两位小数：库里是 decimal(12,2)，多出来的位数会被 MySQL 静默四舍五入，
 * 与其让人事后在库里发现 8500.567 变成了 8500.57，不如在入参处就定死。
 */
export function normalizeSalary(raw: unknown, label: string): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || value > MAX_SALARY) {
    throw new ApiError(`${label}需在 0 - ${MAX_SALARY} 之间`);
  }
  return Math.round(value * 100) / 100;
}

/** decimal 列由驱动以字符串返回；空值统一成 null，前端据此显示「—」。 */
export function toSalaryAmount(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

/**
 * 解密一个涉密列。解不开时返回空串 ——
 * 一条坏数据不该让整页列表 500，但也不会把密文当明文显示出去。
 */
function readSecret(value: unknown, field: string): string {
  return decryptSecretSafe(value, field);
}

/** 写库前统一加密。已经是密文的原样返回，避免重复加密（迁移/回写场景）。 */
function writeSecret(value: string, field: string): string {
  if (value === '' || isEncryptedSecret(value)) return value;
  return encryptSecret(value, field);
}

export interface UserListItem {
  id: number;
  username: string;
  /** 主项目：数据范围按它判定（也是列表里第一个项目） */
  departmentId: number;
  /** 主项目 + 额外勾选的项目，主项目排第一 */
  departmentIds: number[];
  /** 所有项目的名称，按显示顺序拼接 */
  departmentName: string;
  nickname: string;
  /** 职位，未填 = 空串 */
  position: string;
  /** 考勤工资（元），未填 = null（不是 0：还没定薪和 0 元是两件事） */
  attendanceSalary: number | null;
  /** 实际工资（元），未填 = null */
  actualSalary: number | null;
  /** 离职日期 YYYY-MM-DD；空串 = 在职 */
  resignDate: string;
  /** 开户行名称（明文，用于识别工资卡） */
  bankName: string;
  /** 工资银行账号，**接口一律返回脱敏值**；完整值需走「查看完整」单条接口 */
  bankAccount: string;
  /** 银行行号，**接口一律返回脱敏值** */
  bankCode: string;
  avatar: string;
  email: string;
  mobile: string;
  /** 身份证号，**接口一律返回脱敏值**（密文落库，展示与回填都只走「查看完整」接口） */
  idCard: string;
  motto: string;
  gender: string;
  status: string;
  loginFailure: number;
  lastLoginTime: number;
  lastLoginIp: string;
  createTime: number;
  roles: UserRoleBrief[];
  isSuper: boolean;
  /** 当前登录账号能否编辑/删除它（前端据此隐藏按钮，服务端仍会再校验） */
  operable: boolean;
  self: boolean;
}

export interface UserListQuery {
  page: number;
  limit: number;
  keyword: string;
  status: '' | 'enable' | 'disable';
  /** 按性别筛选；空串 = 不限 */
  gender: '' | Gender;
  /** 按部门筛选（含子部门）。0 = 不限 */
  departmentId: number;
  /** 按角色筛选（角色管理右侧「角色用户」用）。0 = 不限 */
  roleId: number;
  /** 排除某个角色的成员（「分配用户」弹窗里挑还没加入的人）。0 = 不限 */
  excludeRoleId: number;
  /** 排除当前登录账号：批量分配不允许对自己动手，列出来只会让人白选 */
  excludeSelf: boolean;
}

export interface UserListResult {
  list: UserListItem[];
  /** 命中当前筛选条件的条数（分页用） */
  total: number;
  /** 可见范围内、不带任何筛选的账号总数：部门树根节点显示它，不随筛选变化 */
  allTotal: number;
  page: number;
  limit: number;
}

export function normalizeUserListQuery(raw: unknown): UserListQuery {
  const value = (raw ?? {}) as Record<string, unknown>;
  const page = Math.max(1, Number(value.page ?? 1) || 1);
  const limit = Math.min(100, Math.max(1, Number(value.limit ?? 10) || 10));
  const keyword = typeof value.keyword === 'string' ? value.keyword.trim() : '';
  const status = value.status === 'enable' || value.status === 'disable' ? value.status : '';
  const rawGender = typeof value.gender === 'string' ? value.gender : '';
  const gender: '' | Gender = (GENDERS as readonly string[]).includes(rawGender)
    ? (rawGender as Gender)
    : '';
  const departmentId = Math.max(0, Number(value.departmentId ?? 0) || 0);
  const roleId = Math.max(0, Number(value.roleId ?? 0) || 0);
  const excludeRoleId = Math.max(0, Number(value.excludeRoleId ?? 0) || 0);
  const excludeSelf = value.excludeSelf === true || value.excludeSelf === 'true' || value.excludeSelf === 1;
  return {
    page,
    limit,
    keyword,
    status,
    gender,
    departmentId,
    roleId,
    excludeRoleId,
    excludeSelf,
  };
}

function toListItem(
  row: UserDbRow,
  departmentName: string,
  departmentIds: number[],
): Omit<UserListItem, 'roles' | 'isSuper' | 'operable' | 'self'> {
  return {
    id: row.id,
    username: row.username,
    departmentId: Number(row.department_id ?? 0),
    departmentIds,
    departmentName,
    nickname: row.nickname,
    position: row.position ?? '',
    attendanceSalary: toSalaryAmount(row.attendance_salary),
    actualSalary: toSalaryAmount(row.actual_salary),
    resignDate: String(row.resign_date ?? ''),
    // 开户行名称要用来辨认「哪张卡」，所以在服务端解密后照常展示；
    // 账号、行号、身份证一律只给脱敏值 —— 前端从来没拿到过明文，
    // 截图、抓包、浏览器缓存都不会成为泄露途径。
    bankName: readSecret(row.bank_name, SECRET_FIELDS.bankName),
    bankAccount: maskBankAccount(readSecret(row.bank_account, SECRET_FIELDS.bankAccount)),
    bankCode: maskBankCode(readSecret(row.bank_code, SECRET_FIELDS.bankCode)),
    avatar: row.avatar,
    email: row.email,
    mobile: row.mobile,
    // 身份证号同样涉密：列表只给掩码，编辑回填走「查看完整」接口。
    idCard: maskIdCard(readSecret(row.id_card, SECRET_FIELDS.idCard)),
    motto: row.motto,
    gender: normalizeGender(row.gender),
    status: row.status,
    loginFailure: Number(row.login_failure ?? 0),
    lastLoginTime: Number(row.last_login_time ?? 0),
    lastLoginIp: row.last_login_ip,
    createTime: Number(row.create_time ?? 0),
  };
}

/** 这批账号的角色，一次查完（避免每一行再查一次）。 */
async function loadAccessMap(ids: readonly number[]): Promise<Map<number, AccessRow[]>> {
  const map = new Map<number, AccessRow[]>();
  if (ids.length === 0) return map;

  const pool = getPool();
  const [rows] = await pool.query<AccessRow[]>(
    `SELECT ur.\`user_id\`, ur.\`role_id\`, r.\`name\`, r.\`code\`, r.\`rules\`, r.\`status\`
       FROM \`user_role\` ur
       INNER JOIN \`role\` r ON r.\`id\` = ur.\`role_id\`
      WHERE ur.\`user_id\` IN (?)`,
    [ids],
  );
  for (const row of rows) {
    const list = map.get(row.user_id) ?? [];
    list.push(row);
    map.set(row.user_id, list);
  }
  return map;
}

export function isSuperAccess(access: readonly AccountAccessRow[]): boolean {
  return access.some((row) => parseRules(row.rules).includes('*') && row.status === 1);
}

/**
 * 能不能操作这个账号（编辑、删除、改状态、重置口令都看它）：
 *   · 超管全通；
 *   · 不能碰别的超管；
 *   · 目标账号的其余角色规则必须 ⊆ 我的规则（否则就是「管理比自己权限大的人」）。
 *
 * 「最小角色」（普通用户 / 只读访客）不参与比较。它是每个账号的权限下界，里面有
 * 仪表盘这类人人可见的展示节点，而部门管理员通常不勾这些展示节点 —— 严格比较会
 * 让「管理员看自己部门里的普通用户全是只读」，编辑/删除按钮整片消失、接口也 403。
 * 这和角色分配那处（`canAssignRole`）是同一个坑，两处口径必须一致：
 * 下界角色不是「更高的权限」，不构成越权。
 */
export function canOperateAccount(
  context: AdminContext,
  access: readonly AccountAccessRow[],
): boolean {
  if (context.isSuper) return true;
  if (isSuperAccess(access)) return false;
  const mine = new Set(ruleIdsToNumbers(context.ruleIds));
  return access
    .filter((row) => !isFloorRole({ code: String(row.code ?? ''), name: row.name }))
    .every((row) => ruleIdsToNumbers(parseRules(row.rules)).every((id) => mine.has(id)));
}

/** 部门表整棵（含停用），部门数量是两位数级别，直接全量取来判断子树。 */
async function listDepartmentNodes(): Promise<Array<{ id: number; pid: number; name: string }>> {
  const pool = getPool();
  const [rows] = await pool.query<
    Array<{ id: number; pid: number; name: string } & RowDataPacket>
  >('SELECT `id`,`pid`,`name` FROM `department` ORDER BY `weigh` DESC, `id` ASC');
  return rows.map((row) => ({ id: row.id, pid: row.pid, name: row.name }));
}

/**
 * 写操作护栏：目标账号必须在当前登录账号的部门范围内（本人永远算在内）。
 *
 * 归属以 `user_department` 为准，而且**任一项目落在范围内就算可见** —— 一个账号
 * 可以同时属于 A、B 两个项目，只拿主项目判定会把他当成「范围外的人」，和列表的
 * 口径也对不上（列表是 `user_id IN (SELECT ... department_id IN (?))`）。
 * 调用方传进来的 department_id 只在映射表里查不到这个账号时兜底。
 */
export async function assertUsersInScope(
  context: AdminContext,
  targets: ReadonlyArray<{ id: number; department_id?: number | null }>,
): Promise<void> {
  const scope = await resolveDepartmentScope(context);
  if (scope.departmentIds === null) return;
  const allowed = scope.departmentIds;

  const map = await loadUserDepartments(targets.map((row) => Number(row.id)));
  for (const row of targets) {
    const id = Number(row.id);
    if (id === scope.selfId) continue;
    const fallback = Number(row.department_id ?? 0);
    const departments = map.get(id) ?? (fallback > 0 ? [fallback] : []);
    if (!departments.some((departmentId) => allowed.includes(departmentId))) {
      throw new ApiError('只能操作本项目及下级项目的账号');
    }
  }
}

export interface UserListConditions {
  where: string[];
  params: unknown[];
  scope: DepartmentScope;
  departments: Array<{ id: number; pid: number; name: string }>;
}

/**
 * 列表的 where 条件。
 *
 * 抽出来是因为「导出」和「列表」必须共用同一套口径 —— 导出的行一旦不是
 * 屏幕上看到的那一批，用户第一反应就是数据错了，而排查这种问题最费时间。
 */
export async function buildUserListConditions(
  context: AdminContext,
  query: UserListQuery,
): Promise<UserListConditions> {
  const where: string[] = [];
  const params: unknown[] = [];

  const scope = await resolveDepartmentScope(context);
  const departments = await listDepartmentNodes();

  // 1) 数据范围永远先落地：前端不传 departmentId 也照样只能看到自己那棵树。
  const visible = userScopeCondition(scope);
  if (visible) {
    where.push(visible.clause);
    params.push(...visible.params);
  }

  // 2) 前端部门筛选只能「在范围内再收窄」，不能用来扩大范围。
  if (query.departmentId > 0) {
    if (!isDepartmentVisible(scope, query.departmentId)) {
      where.push('1 = 0');
    } else {
      const ids = collectDepartmentIds(departments, query.departmentId);
      // 选了项目 A 时，归属里有 A 的人都要出现（主项目是 A 的、额外挂了 A 的都在映射表里）。
      // 数据范围条件仍然独立生效，所以这只会「在本范围内收窄」，不会越界。
      where.push(
        '`id` IN (SELECT `user_id` FROM `user_department` WHERE `department_id` IN (?))',
      );
      params.push(ids);
    }
  }
  if (query.status) {
    where.push('`status` = ?');
    params.push(query.status);
  }
  if (query.gender) {
    where.push('`gender` = ?');
    params.push(query.gender);
  }
  if (query.roleId > 0) {
    // 子查询而不是 JOIN：JOIN 会让一个挂了多个角色的账号在 COUNT 里被算两次。
    where.push('`id` IN (SELECT `user_id` FROM `user_role` WHERE `role_id` = ?)');
    params.push(query.roleId);
  }
  if (query.excludeRoleId > 0) {
    where.push('`id` NOT IN (SELECT `user_id` FROM `user_role` WHERE `role_id` = ?)');
    params.push(query.excludeRoleId);
  }
  if (query.excludeSelf) {
    where.push('`id` <> ?');
    params.push(context.admin.id);
  }
  if (query.keyword) {
    const like = `%${query.keyword}%`;
    where.push('(`username` LIKE ? OR `nickname` LIKE ? OR `email` LIKE ? OR `mobile` LIKE ?)');
    params.push(like, like, like, like);
  }

  return { where, params, scope, departments };
}

export async function listUsers(
  context: AdminContext,
  query: UserListQuery,
): Promise<UserListResult> {
  const { where, params, scope, departments } = await buildUserListConditions(context, query);
  const departmentNames = new Map(departments.map((dept) => [dept.id, dept.name]));

  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const pool = getPool();

  // 「全部部门」是相对当前登录人而言的：非超管只统计自己范围内的人，
  // 否则左树挂着一个全库数字，点进去却只列出几个人，反而更让人困惑。
  // 这里用「只按部门」的条件，保证与部门树各节点人数相加对得上。
  const totalScope = userDepartmentScopeCondition(scope);
  const totalClause = totalScope ? `WHERE ${totalScope.clause}` : '';

  const [[countRows], [allCountRows], [rows]] = await Promise.all([
    pool.query<Array<{ total: number } & RowDataPacket>>(
      `SELECT COUNT(*) AS total FROM \`user\` ${clause}`,
      params,
    ),
    // 与筛选无关的一次 COUNT：给部门树根节点用，不随搜索/状态/性别筛选抖动。
    pool.query<Array<{ total: number } & RowDataPacket>>(
      `SELECT COUNT(*) AS total FROM \`user\` ${totalClause}`,
      totalScope?.params ?? [],
    ),
    pool.query<UserDbRow[]>(
      `SELECT \`id\`,\`username\`,${primaryDepartmentSql()} AS \`department_id\`,\`nickname\`,\`position\`,\`attendance_salary\`,\`actual_salary\`,\`resign_date\`,\`bank_name\`,\`bank_account\`,\`bank_code\`,\`avatar\`,\`email\`,\`mobile\`,\`id_card\`,\`motto\`,\`gender\`,\`status\`,
              \`login_failure\`,\`last_login_time\`,\`last_login_ip\`,\`create_time\`
         FROM \`user\` ${clause}
        ORDER BY \`id\` ASC
        LIMIT ? OFFSET ?`,
      [...params, query.limit, (query.page - 1) * query.limit],
    ),
  ]);

  const accessMap = await loadAccessMap(rows.map((row) => row.id));
  const projectMap = await loadUserDepartments(rows.map((row) => row.id));

  return {
    list: rows.map((row) => {
      const access = accessMap.get(row.id) ?? [];
      const primary = Number(row.department_id ?? 0);
      // 主项目放第一，映射表里的其余项目接在后面；两者可能重复，去重后再取名。
      const ids = [...new Set([primary, ...(projectMap.get(row.id) ?? [])])].filter((id) => id > 0);
      const names = ids
        .map((id) => departmentNames.get(id))
        .filter((name): name is string => Boolean(name));
      return {
        ...toListItem(row, names.join('、'), ids),
        roles: access.map((item) => ({ id: item.role_id, name: item.name })),
        isSuper: isSuperAccess(access),
        operable: canOperateAccount(context, access),
        self: row.id === context.admin.id,
      };
    }),
    total: Number(countRows[0]?.total ?? 0),
    allTotal: Number(allCountRows[0]?.total ?? 0),
    page: query.page,
    limit: query.limit,
  };
}

/** 导出上限：超过这个量级就不该用「导出当前筛选」了，请先缩小范围。 */
export const MAX_EXPORT_ROWS = 5000;

export interface UserExportRow {
  username: string;
  nickname: string;
  position: string;
  /** 考勤工资（元），null = 未填写，导出时留空 */
  attendanceSalary: number | null;
  /** 实际工资（元），null = 未填写，导出时留空 */
  actualSalary: number | null;
  bankName: string;
  bankAccount: string;
  bankCode: string;
  email: string;
  mobile: string;
  gender: Gender;
  departmentName: string;
  roleNames: string;
  status: string;
  createTime: number;
  lastLoginTime: number;
  lastLoginIp: string;
}

/**
 * 导出：与列表同一套筛选条件，但不分页。
 *
 * 多取一行用来判断「是不是被截断了」：调用方需要如实告诉用户
 * 「只导出了前 5000 条」，而不是悄悄少一半。
 */
export async function listUsersForExport(
  context: AdminContext,
  query: UserListQuery,
): Promise<{ rows: UserExportRow[]; total: number; truncated: boolean }> {
  const { where, params, departments } = await buildUserListConditions(context, query);
  const departmentNames = new Map(departments.map((dept) => [dept.id, dept.name]));
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const pool = getPool();

  const [[countRows], [rawRows]] = await Promise.all([
    pool.query<Array<{ total: number } & RowDataPacket>>(
      `SELECT COUNT(*) AS total FROM \`user\` ${clause}`,
      params,
    ),
    pool.query<UserDbRow[]>(
      `SELECT \`id\`,\`username\`,${primaryDepartmentSql()} AS \`department_id\`,\`nickname\`,\`position\`,\`attendance_salary\`,\`actual_salary\`,\`resign_date\`,\`bank_name\`,\`bank_account\`,\`bank_code\`,\`avatar\`,\`email\`,\`mobile\`,\`id_card\`,\`motto\`,\`gender\`,\`status\`,
              \`login_failure\`,\`last_login_time\`,\`last_login_ip\`,\`create_time\`
         FROM \`user\` ${clause}
        ORDER BY \`id\` ASC
        LIMIT ?`,
      [...params, MAX_EXPORT_ROWS + 1],
    ),
  ]);

  const truncated = rawRows.length > MAX_EXPORT_ROWS;
  const rows = truncated ? rawRows.slice(0, MAX_EXPORT_ROWS) : rawRows;
  const accessMap = await loadAccessMap(rows.map((row) => row.id));
  const projectMap = await loadUserDepartments(rows.map((row) => row.id));

  return {
    rows: rows.map((row) => ({
      username: row.username,
      nickname: row.nickname,
      position: row.position ?? '',
      attendanceSalary: toSalaryAmount(row.attendance_salary),
      actualSalary: toSalaryAmount(row.actual_salary),
      bankName: readSecret(row.bank_name, SECRET_FIELDS.bankName),
      // 导出是文件，落地后不受系统管控，同样只给脱敏值。
      bankAccount: maskBankAccount(readSecret(row.bank_account, SECRET_FIELDS.bankAccount)),
      bankCode: maskBankCode(readSecret(row.bank_code, SECRET_FIELDS.bankCode)),
      email: row.email,
      mobile: row.mobile,
      gender: normalizeGender(row.gender),
      departmentName: [
        ...new Set([Number(row.department_id ?? 0), ...(projectMap.get(row.id) ?? [])]),
      ]
        .filter((id) => id > 0)
        .map((id) => departmentNames.get(id))
        .filter((name): name is string => Boolean(name))
        .join('、'),
      roleNames: (accessMap.get(row.id) ?? []).map((item) => item.name).join('、'),
      status: row.status,
      createTime: Number(row.create_time ?? 0),
      lastLoginTime: Number(row.last_login_time ?? 0),
      lastLoginIp: row.last_login_ip,
    })),
    total: Number(countRows[0]?.total ?? 0),
    truncated,
  };
}

export interface ImportUserGuard {
  departmentId: number;
  visible: boolean;
  operable: boolean;
  self: boolean;
}

/**
 * 导入时的「已有账号能不能改」。和单条编辑用同一组判据
 * （部门范围 + 权限不低于自己），区别只是**不抛错** ——
 * 导入需要的是「这一行有问题」，而不是让整批请求失败。
 */
export async function inspectUsersForImport(
  context: AdminContext,
  ids: readonly number[],
): Promise<Map<number, ImportUserGuard>> {
  const map = new Map<number, ImportUserGuard>();
  if (ids.length === 0) return map;

  const pool = getPool();
  const [rows] = await pool.query<Array<{ id: number; department_id: number } & RowDataPacket>>(
    `SELECT \`id\`,${primaryDepartmentSql()} AS \`department_id\` FROM \`user\` WHERE \`id\` IN (?)`,
    [ids],
  );
  const scope = await resolveDepartmentScope(context);
  const accessMap = await loadAccessMap(ids);

  for (const row of rows) {
    const id = Number(row.id);
    const departmentId = Number(row.department_id ?? 0);
    map.set(id, {
      departmentId,
      visible: isUserVisible(scope, { id, departmentId }),
      operable: canOperateAccount(context, accessMap.get(id) ?? []),
      self: id === context.admin.id,
    });
  }
  return map;
}

export interface UserPayload {
  username: string;
  /** 空串 = 不修改密码（仅编辑时允许） */
  password: string;
  nickname: string;
  /** 职位，可为空，最多 50 个字符 */
  position: string;
  /**
   * 考勤工资 / 实际工资（元）。
   *
   * 与银行字段同一套语义：`undefined` = 本次不修改（分配角色 / 项目这类局部编辑），
   * `null` = 清空，数字 = 按值写入（最多两位小数）。
   */
  attendanceSalary?: number | null;
  actualSalary?: number | null;
  /**
   * 离职日期（YYYY-MM-DD）。
   *
   * 与工资字段同一套语义：`undefined` = 本次不修改，`''` = 恢复在职，日期 = 按值写入。
   * 它既是资料也是算钱的开关：只有填了离职日期的人，考勤页才会按「最后一次考勤往前」
   * 把罚款折成工时扣掉。
   */
  resignDate?: string;
  /**
   * 开户行名称 / 工资银行账号 / 银行行号。
   *
   * `undefined` = 本次不修改（「分配角色」「分配项目」这类局部编辑就这样传），
   * `''` = 显式清空。分开这两种状态，局部编辑才不会把银行资料误抹掉，
   * 前端也不必为了改角色而把完整账号再回传一遍。
   */
  bankName?: string;
  bankAccount?: string;
  bankCode?: string;
  /**
   * 身份证号。与银行字段同一套语义：`undefined` = 不修改，`''` = 清空。
   *
   * 列表接口只返回掩码，编辑回填要另调「查看完整」接口；如果这次没取到原文
   * （比如请求失败），前端就不带这个字段，服务端保留原值而不是写进一串星号。
   */
  idCard?: string;
  email: string;
  mobile: string;
  motto: string;
  /** unknown 保密 / male 男 / female 女 */
  gender: Gender;
  status: string;
  /** 主项目：0 = 未分配；取 departmentIds 的第一项，兼容只传 departmentId 的老调用方 */
  departmentId: number;
  /** 一个账号可归属多个项目；空数组 = 未分配 */
  departmentIds: number[];
  /** 至少一个：角色是唯一的权限来源 */
  roleIds: number[];
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 离职日期：`undefined` = 不改，空串 / null = 恢复在职，其余必须是真实存在的一天。
 *
 * 与考勤日期同一条口径：`2026-02-30` 在非严格 sql_mode 下会被写成 `0000-00-00`，
 * 那之后既分不清谁离职、也没法从「最后一次考勤」往前扣。
 */
export function normalizeResignDate(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  const text = asText(value);
  if (!text) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new ApiError('离职日期格式不正确');
  const [year = 0, month = 1, day = 1] = text.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new ApiError('离职日期不正确');
  }
  return text;
}

/** 银行字段专用：没传 = 不改；传了（含空串）= 按传入值覆盖。 */
function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return asText(value);
}

/**
 * 入参校验。抽成纯函数（不碰数据库）是为了能单测：
 * 表单校验在前后端各有一份，后端的这份才是真正生效的那份。
 */
export function normalizeUserPayload(
  raw: unknown,
  options: { requireUsername: boolean; requirePassword: boolean },
): UserPayload {
  const body = (raw ?? {}) as Record<string, unknown>;
  const username = asText(body.username);
  const password = typeof body.password === 'string' ? body.password : '';
  const nickname = asText(body.nickname);
  const position = asText(body.position);
  // 工资：没传 = 不改；显式传 null / 空串 = 清空。金额校验在函数内部完成。
  const attendanceSalary = normalizeSalary(body.attendanceSalary, '考勤工资');
  const actualSalary = normalizeSalary(body.actualSalary, '实际工资');
  const resignDate = normalizeResignDate(body.resignDate);
  const bankName = optionalText(body.bankName);
  const bankAccount = optionalText(body.bankAccount);
  const bankCode = optionalText(body.bankCode);
  const email = asText(body.email);
  const mobile = asText(body.mobile);
  // 与银行字段一致：没传 = 不改。列表只回掩码，把掩码当新值写回去等于抹掉真号。
  const idCard = optionalText(body.idCard)?.toUpperCase();
  const motto = asText(body.motto);
  const gender = normalizeGender(body.gender);
  const status = body.status === 'disable' ? 'disable' : 'enable';
  // 新表单传 departmentIds（多选）；老调用方 / Excel 导入仍只传 departmentId。
  const rawDepartments = Array.isArray(body.departmentIds)
    ? body.departmentIds
    : body.departmentId === undefined
      ? []
      : [body.departmentId];
  const departmentIds = [
    ...new Set(
      rawDepartments
        .map((item) => Number(item))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];
  const departmentId = departmentIds[0] ?? 0;

  if (options.requireUsername) {
    if (username.length < USERNAME_MIN || username.length > USERNAME_MAX) {
      throw new ApiError(`账号长度需在 ${USERNAME_MIN}-${USERNAME_MAX} 个字符之间`);
    }
    if (!USERNAME_PATTERN.test(username)) {
      throw new ApiError('账号只能包含字母、数字、下划线和短横线');
    }
  }
  if (options.requirePassword) {
    if (password.length < PASSWORD_MIN_LENGTH) {
      throw new ApiError(`密码至少 ${PASSWORD_MIN_LENGTH} 位`);
    }
  } else if (password && password.length < PASSWORD_MIN_LENGTH) {
    throw new ApiError(`密码至少 ${PASSWORD_MIN_LENGTH} 位`);
  }

  if (nickname.length > 50) throw new ApiError('昵称不能超过 50 个字符');
  if (position.length > 50) throw new ApiError('职位不能超过 50 个字符');
  if (bankName !== undefined && bankName.length > 100) {
    throw new ApiError('开户行名称不能超过 100 个字符');
  }
  if (bankAccount !== undefined && bankAccount.length > 50) {
    throw new ApiError('工资银行账号不能超过 50 个字符');
  }
  if (bankCode !== undefined && bankCode.length > 20) {
    throw new ApiError('银行行号不能超过 20 个字符');
  }
  // 把列表里的脱敏值原样回传时直接拒绝：否则真实账号会被 `****` 覆盖。
  if (bankAccount !== undefined && bankAccount.includes('*')) {
    throw new ApiError('工资银行账号不能包含掩码字符，请填写完整账号');
  }
  if (bankCode !== undefined && bankCode.includes('*')) {
    throw new ApiError('银行行号不能包含掩码字符，请填写完整行号');
  }
  if (email && (!EMAIL_PATTERN.test(email) || email.length > 100)) {
    throw new ApiError('邮箱格式不正确');
  }
  if (mobile && !MOBILE_PATTERN.test(mobile)) throw new ApiError('手机号格式不正确');
  // 掩码值必须拒绝：`150102********1234` 通过 format 校验会把真号覆盖掉。
  if (idCard !== undefined && idCard.includes('*')) {
    throw new ApiError('身份证号不能包含掩码字符，请填写完整号码');
  }
  if (idCard && !ID_CARD_PATTERN.test(idCard)) throw new ApiError('身份证号格式不正确（18 位）');
  if (motto.length > 255) throw new ApiError('签名不能超过 255 个字符');

  const roleIds = [
    ...new Set(
      (Array.isArray(body.roles) ? body.roles : [])
        .map((item) => Number(item))
        .filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];

  return {
    username,
    password,
    nickname,
    position,
    attendanceSalary,
    actualSalary,
    resignDate,
    bankName,
    bankAccount,
    bankCode,
    email,
    mobile,
    idCard,
    motto,
    gender,
    status,
    departmentId,
    departmentIds,
    roleIds,
  };
}

/** 批量的 id 列表：去重、去非法值，并限制一次最多 100 条。 */
export function normalizeUserIds(raw: unknown): number[] {
  const source = Array.isArray(raw) ? raw : [];
  const ids = [
    ...new Set(source.map((item) => Number(item)).filter((id) => Number.isInteger(id) && id > 0)),
  ];
  if (ids.length === 0) throw new ApiError('请先选择账号');
  if (ids.length > MAX_BATCH) throw new ApiError(`一次最多处理 ${MAX_BATCH} 个账号`);
  return ids;
}

/**
 * 角色的归属校验。
 *
 * 没有角色就没有任何菜单和接口权限，登录进去是一个空后台 —— 与其让人
 * 事后排查「为什么什么都点不了」，不如在保存时就拦住。
 */
async function resolveRoleIds(
  context: AdminContext,
  roleIds: readonly number[],
): Promise<number[]> {
  if (roleIds.length === 0) throw new ApiError('至少需要一个角色');

  const roles = await listRoleRows();
  const byId = new Map(roles.map((role) => [role.id, role]));
  for (const id of roleIds) {
    const role = byId.get(id);
    if (!role) throw new ApiError(`角色不存在：${id}`);
    if (role.status !== 1) throw new ApiError(`角色已停用：${role.name}`);
    if (!canAssignRole(context, role)) {
      throw new ApiError(`不能分配角色「${role.name}」：它的权限超出你的范围`);
    }
  }
  return [...roleIds];
}

/**
 * 所有项目都必须真实、启用，且落在当前登录账号的数据范围内。
 *
 * 非超管不允许新建「无项目」账号，也不允许把人调到范围外：那样等于
 * 用一次编辑把账号从自己可见范围里抹掉（或者塞进别人的范围里）。
 * 多选时逐项校验，任何一项越界都整单拒绝，不做「部分成功」。
 */
async function resolveDepartmentIds(
  context: AdminContext,
  departmentIds: readonly number[],
  target?: { id: number; departmentId: number },
): Promise<number[]> {
  const scope: DepartmentScope = await resolveDepartmentScope(context);
  if (departmentIds.length === 0) {
    // 只有「本来就没项目的本人」才允许在编辑里保留 0（见 assertDepartmentAssignable）。
    assertDepartmentAssignable(scope, 0, target);
    return [];
  }
  for (const id of departmentIds) assertDepartmentAssignable(scope, id);

  const pool = getPool();
  const [rows] = await pool.query<Array<{ id: number; status: number } & RowDataPacket>>(
    'SELECT `id`,`status` FROM `department` WHERE `id` IN (?)',
    [departmentIds],
  );
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  for (const id of departmentIds) {
    const dept = byId.get(id);
    if (!dept) throw new ApiError(`所属项目不存在：${id}`);
    if (dept.status !== 1) throw new ApiError(`项目已停用，请选择其它项目：${id}`);
  }
  return [...departmentIds];
}

/** 账号 ↔ 项目 映射整份重写：与 syncRoles 同样的「先删后插」口径，第一个是主项目。 */
const syncDepartments = syncUserDepartments;

/** 一批账号的全部项目：主项目排第一，其余按 department_id 升序。 */
export async function loadUserDepartments(ids: readonly number[]): Promise<Map<number, number[]>> {
  const map = new Map<number, number[]>();
  if (ids.length === 0) return map;
  const pool = getPool();
  const [rows] = await pool.query<Array<{ user_id: number; department_id: number } & RowDataPacket>>(
    'SELECT `user_id`,`department_id` FROM `user_department` WHERE `user_id` IN (?) ORDER BY `user_id` ASC, `is_primary` DESC, `department_id` ASC',
    [ids],
  );
  for (const row of rows) {
    const list = map.get(Number(row.user_id)) ?? [];
    list.push(Number(row.department_id));
    map.set(Number(row.user_id), list);
  }
  return map;
}

async function assertUsernameFree(username: string, exceptId?: number): Promise<void> {
  const pool = getPool();
  const [rows] = await pool.query<Array<{ id: number } & RowDataPacket>>(
    'SELECT `id` FROM `user` WHERE `username` = ? LIMIT 1',
    [username],
  );
  const existing = rows[0];
  if (!existing) return;
  if (exceptId && existing.id === exceptId) return;
  throw new ApiError('该账号已存在');
}

async function syncRoles(
  connection: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  userId: number,
  roleIds: readonly number[],
): Promise<void> {
  await connection.query('DELETE FROM `user_role` WHERE `user_id` = ?', [userId]);
  if (roleIds.length === 0) return;
  await connection.query('INSERT INTO `user_role` (`user_id`,`role_id`) VALUES ?', [
    roleIds.map((id) => [userId, id]),
  ]);
}

export async function createUser(context: AdminContext, input: UserPayload): Promise<number> {
  await assertUsernameFree(input.username);
  const roleIds = await resolveRoleIds(context, input.roleIds);
  const departments = await resolveDepartmentIds(context, input.departmentIds);

  const pool = getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const ts = nowSeconds();
    const password = await hashPassword(input.password);
    const [result] = await connection.query<ResultSetHeader>(
      'INSERT INTO `user` (`username`,`nickname`,`position`,`attendance_salary`,`actual_salary`,`resign_date`,`bank_name`,`bank_account`,`bank_code`,`email`,`mobile`,`id_card`,`motto`,`gender`,`password`,`status`,`create_time`,`update_time`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [
        input.username,
        input.nickname || input.username,
        input.position,
        input.attendanceSalary ?? null,
        input.actualSalary ?? null,
        input.resignDate ?? '',
        // 涉密字段一律密文落库：这一层是「库被拿走」时的最后一道防线。
        writeSecret(input.bankName ?? '', SECRET_FIELDS.bankName),
        writeSecret(input.bankAccount ?? '', SECRET_FIELDS.bankAccount),
        writeSecret(input.bankCode ?? '', SECRET_FIELDS.bankCode),
        input.email,
        input.mobile,
        writeSecret(input.idCard ?? '', SECRET_FIELDS.idCard),
        input.motto,
        input.gender,
        password,
        input.status,
        ts,
        ts,
      ],
    );
    await syncRoles(connection, result.insertId, roleIds);
    await syncDepartments(connection, result.insertId, departments);
    await connection.commit();
    return result.insertId;
  } catch (error) {
    await connection.rollback();
    // 并发创建时先查后插会同时通过，唯一索引是最后一道闸。
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
      throw new ApiError('该账号已存在');
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function loadTarget(id: number): Promise<{ row: UserDbRow; access: AccessRow[] }> {
  const pool = getPool();
  const [rows] = await pool.query<UserDbRow[]>(
    `SELECT u.*, ${primaryDepartmentSql('u')} AS \`department_id\` FROM \`user\` u WHERE u.\`id\` = ? LIMIT 1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new ApiError('账号不存在');
  const access = (await loadAccessMap([id])).get(id) ?? [];
  return { row, access };
}

function assertOperable(context: AdminContext, access: readonly AccessRow[]): void {
  if (!canOperateAccount(context, access)) {
    throw new ApiError('没有权限操作该账号（对方权限不低于你）');
  }
}

/** 全库还剩几个超管。用来挡住「把最后一个超管删了/降级了」。 */
export async function countSupers(): Promise<number> {
  const pool = getPool();
  const [rows] = await pool.query<AccessRow[]>(
    'SELECT ur.`user_id`, ur.`role_id`, r.`name`, r.`rules`, r.`status` FROM `user_role` ur INNER JOIN `role` r ON r.`id` = ur.`role_id`',
  );
  const byUser = new Map<number, AccessRow[]>();
  for (const row of rows) {
    const list = byUser.get(row.user_id) ?? [];
    list.push(row);
    byUser.set(row.user_id, list);
  }
  let total = 0;
  for (const list of byUser.values()) if (isSuperAccess(list)) total += 1;
  return total;
}

/**
 * 把唯一的超管降级，等于系统里再没人能改权限 —— 和「删掉最后一个超管」是同一件事。
 *
 * 判据是「改完之后还算不算超管」，不是「有没有动过角色」：给最后一个超管改昵称
 * 不该被拦。编辑账号与「分配角色」两个入口都走它，避免只堵住其中一条。
 */
async function assertSuperRemains(
  access: readonly AccountAccessRow[],
  nextRoleIds: readonly number[],
): Promise<void> {
  if (!isSuperAccess(access)) return;
  if ((await countSupers()) > 1) return;

  const roles = await listRoleRows();
  const stillSuper = nextRoleIds.some((roleId) => {
    const role = roles.find((item) => item.id === roleId);
    return role ? parseRules(role.rules).includes('*') : false;
  });
  if (!stillSuper) throw new ApiError('这是最后一个超级管理员，不能移除它的超管角色');
}

/** 编辑账号。账号名不可改：改账号会让历史日志对不上人。 */
export async function updateUser(
  context: AdminContext,
  id: number,
  input: UserPayload,
): Promise<void> {
  const { row, access } = await loadTarget(id);
  await assertUsersInScope(context, [row]);
  assertOperable(context, access);

  const self = id === context.admin.id;
  if (self && input.status === 'disable') {
    throw new ApiError('不能停用自己的账号');
  }

  const roleIds = await resolveRoleIds(context, input.roleIds);
  const departments = await resolveDepartmentIds(context, input.departmentIds, {
    id,
    departmentId: Number(row.department_id ?? 0),
  });

  await assertSuperRemains(access, roleIds);

  const pool = getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const params: unknown[] = [
      input.nickname,
      input.position,
      input.email,
      input.mobile,
      input.motto,
      input.gender,
      input.status,
    ];
    let sql = 'UPDATE `user` SET `nickname`=?,`position`=?,`email`=?,`mobile`=?,`motto`=?,`gender`=?,`status`=?';

    // 工资 / 离职日期：没传就保留原值（局部编辑），传 null 或空串 = 清空。
    for (const [column, value] of [
      ['attendance_salary', input.attendanceSalary],
      ['actual_salary', input.actualSalary],
      ['resign_date', input.resignDate],
    ] as const) {
      if (value === undefined) continue;
      sql += `,\`${column}\`=?`;
      params.push(value);
    }

    // 涉密字段：没传就保留原值。「分配角色 / 分配项目」是局部编辑，
    // 不能因为没带这些字段就把已保存的工资卡和身份证抹掉。
    for (const [column, value, field] of [
      ['bank_name', input.bankName, SECRET_FIELDS.bankName],
      ['bank_account', input.bankAccount, SECRET_FIELDS.bankAccount],
      ['bank_code', input.bankCode, SECRET_FIELDS.bankCode],
      ['id_card', input.idCard, SECRET_FIELDS.idCard],
    ] as const) {
      if (value === undefined) continue;
      sql += `,\`${column}\`=?`;
      params.push(writeSecret(value, field));
    }

    if (input.password) {
      // 改密码顺手把失败计数清掉：否则「密码错误 5 次」的旧记录还会继续锁人。
      sql += ',`password`=?,`login_failure`=0';
      params.push(await hashPassword(input.password));
    }
    sql += ',`update_time`=? WHERE `id`=?';
    params.push(nowSeconds(), id);

    await connection.query(sql, params);
    await syncRoles(connection, id, roleIds);
    await syncDepartments(connection, id, departments);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }

  // 停用或换了密码，都要让已签发的 token 立即失效。
  if (input.status === 'disable' || input.password) await revokeTokens([id]);
}

/**
 * 只重写账号的角色（用户管理 → 分配角色）。
 *
 * 为什么单独一个入口，而不是复用 `updateUser`：
 *   · 权限节点独立（`system/user/assignRole`）：只被授予这个节点的人也要能调通；
 *   · `updateUser` 的基础字段（昵称/邮箱/项目/状态）是整段写入，局部调用必须把
 *     其余字段原样回传才能不覆盖 —— 那是很容易出错的分工，专用入口只要角色。
 * 校验口径与编辑完全一致：目标在部门范围内、权限不高于我、角色我能分配、不动最后一个超管。
 */
export async function assignUserRoles(
  context: AdminContext,
  id: number,
  roleIds: readonly number[],
): Promise<void> {
  const { row, access } = await loadTarget(id);
  await assertUsersInScope(context, [row]);
  assertOperable(context, access);

  const nextRoleIds = await resolveRoleIds(context, roleIds);
  await assertSuperRemains(access, nextRoleIds);

  const pool = getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await syncRoles(connection, id, nextRoleIds);
    await connection.query('UPDATE `user` SET `update_time` = ? WHERE `id` = ?', [nowSeconds(), id]);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * 只重写账号的项目归属（用户管理 → 分配项目）。
 *
 * 与 `assignUserRoles` 同构：不动账号表里的其它字段，主项目取多选的第一项。
 * 项目必须存在、启用，且落在当前登录账号的数据范围内（越界整单拒绝，不做部分成功）。
 */
export async function assignUserDepartments(
  context: AdminContext,
  id: number,
  departmentIds: readonly number[],
): Promise<void> {
  const { row, access } = await loadTarget(id);
  await assertUsersInScope(context, [row]);
  assertOperable(context, access);

  const nextIds = await resolveDepartmentIds(context, departmentIds, {
    id,
    departmentId: Number(row.department_id ?? 0),
  });

  const pool = getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await syncDepartments(connection, id, nextIds);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** 批量分配的两种方式：替换（覆盖成新选的）/ 追加（在原有基础上补）。 */
export type AssignMode = 'replace' | 'append';

/**
 * 批量分配后的最终集合。
 *
 * 追加时**老值排在前面**：项目列表的顺序就是「谁是主项目」，把新项目塞到最前面
 * 等于顺手改了别人的主项目 —— 调岗一次就把一批人的登录归属和可见范围全挪了。
 */
export function mergeAssignIds(
  existing: readonly number[],
  next: readonly number[],
  mode: AssignMode,
): number[] {
  const base = mode === 'append' ? [...existing, ...next] : [...next];
  return [...new Set(base.filter((id) => Number.isInteger(id) && id > 0))];
}

/**
 * 批量改角色（用户管理 → 批量修改角色）。
 *
 * 与单条分配同一套校验：目标必须在数据范围内、权限不高于自己、角色可分配；
 * 但**先整单校验、再一个事务写入**，不做「改了一半报错」—— 批量操作的半成功
 * 比直接失败更难收拾。
 */
export async function assignUserRolesToMany(
  context: AdminContext,
  ids: readonly number[],
  roleIds: readonly number[],
  mode: AssignMode = 'replace',
): Promise<number> {
  if (mode === 'append' && roleIds.length === 0) throw new ApiError('请选择要追加的角色');
  const targets = await assertBatchOperable(context, ids);
  const nextRoleIds = await resolveRoleIds(context, roleIds);

  const plan = targets.map(({ row, access }) => ({
    id: Number(row.id),
    access,
    finalIds: mergeAssignIds(
      access.map((item) => Number(item.role_id)),
      nextRoleIds,
      mode,
    ),
  }));

  // 覆盖模式最容易把「最后一个超管」顺手降成普通账号，逐个确认后再写。
  for (const item of plan) await assertSuperRemains(item.access, item.finalIds);

  const pool = getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const ts = nowSeconds();
    for (const item of plan) {
      await syncRoles(connection, item.id, item.finalIds);
      await connection.query('UPDATE `user` SET `update_time` = ? WHERE `id` = ?', [ts, item.id]);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  return plan.length;
}

/**
 * 批量改项目（用户管理 → 批量修改项目）。
 *
 * 追加 = 原有的项目全保留，新选的补在后面（主项目不动）；替换 = 整份重写成新选的，
 * 第一个成为主项目。非超管在「替换成空」时会被 resolveDepartmentIds 拦下：
 * 那样等于把人从自己的可见范围里抹掉。
 */
export async function assignUserDepartmentsToMany(
  context: AdminContext,
  ids: readonly number[],
  departmentIds: readonly number[],
  mode: AssignMode = 'replace',
): Promise<number> {
  if (mode === 'append' && departmentIds.length === 0) throw new ApiError('请选择要追加的项目');
  const targets = await assertBatchOperable(context, ids);
  const requested = await resolveDepartmentIds(context, departmentIds);
  const existing = await loadUserDepartments(targets.map(({ row }) => Number(row.id)));

  const plan = targets.map(({ row }) => {
    const id = Number(row.id);
    return { id, ids: mergeAssignIds(existing.get(id) ?? [], requested, mode) };
  });

  const pool = getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const ts = nowSeconds();
    for (const item of plan) {
      await syncDepartments(connection, item.id, item.ids);
      await connection.query('UPDATE `user` SET `update_time` = ? WHERE `id` = ?', [ts, item.id]);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  return plan.length;
}

export interface UserBankInfo {
  bankName: string;
  bankAccount: string;
  bankCode: string;
  /** 身份证号：编辑回填用，与银行资料同属「查看完整」范畴 */
  idCard: string;
}

/**
 * 按需读取单个账号的完整涉密资料。
 *
 * 列表 / 详情 / 导出一律脱敏，只有明确点「查看完整」或打开编辑弹窗时才走这里，
 * 并且仍然要求「目标在当前数据范围内、且权限不高于自己」——脱敏不是给越权开后门。
 * 接口是 POST，框架会把它连同请求人与时间一起写进操作日志。
 *
 * 注意：这里是**唯一**会把明文送到前端的地方，接口侧还有频控兜底，
 * 防止有人用脚本按 id 逐个把全库资料拉一遍。
 */
export async function getUserBankInfo(context: AdminContext, id: number): Promise<UserBankInfo> {
  const { row, access } = await loadTarget(id);
  await assertUsersInScope(context, [row]);
  assertOperable(context, access);
  try {
    return {
      // 这里用严格解密：列表可以「一条坏数据只是显示为空」，但「查看完整」
      // 必须给出结论 —— 解不开就明说，别让人以为这个人没填过工资卡。
      bankName: decryptSecret(row.bank_name, SECRET_FIELDS.bankName),
      bankAccount: decryptSecret(row.bank_account, SECRET_FIELDS.bankAccount),
      bankCode: decryptSecret(row.bank_code, SECRET_FIELDS.bankCode),
      idCard: decryptSecret(row.id_card, SECRET_FIELDS.idCard),
    };
  } catch {
    throw new ApiError('涉密资料解密失败，请检查服务端 SENSITIVE_DATA_KEY 配置是否与加密时一致');
  }
}

/** 清掉这些账号的登录态。停用/改密之后不踢下线，等于没生效。 */
export async function revokeTokens(ids: readonly number[]): Promise<void> {
  if (ids.length === 0) return;
  const pool = getPool();
  await pool.query('DELETE FROM `token` WHERE `type` IN (?,?) AND `user_id` IN (?)', [
    TOKEN_TYPE_ADMIN,
    TOKEN_TYPE_ADMIN_REFRESH,
    ids,
  ]);
}

/** 批量校验：全部存在、全部可操作、不含自己。 */
export async function assertBatchOperable(
  context: AdminContext,
  ids: readonly number[],
): Promise<Array<{ row: UserDbRow; access: AccessRow[] }>> {
  if (ids.includes(context.admin.id)) throw new ApiError('不能对自己执行这个操作');

  const pool = getPool();
  const [rows] = await pool.query<UserDbRow[]>('SELECT * FROM `user` WHERE `id` IN (?)', [ids]);
  if (rows.length !== ids.length) throw new ApiError('部分账号不存在，请刷新后重试');

  // 所有批量写操作（停用、删除、角色成员分配）都从这里过，范围校验放在
  // 「能不能操作」之前：先看不见，再谈动不动得了。
  await assertUsersInScope(context, rows);

  const accessMap = await loadAccessMap(ids);
  return rows.map((row) => {
    const access = accessMap.get(row.id) ?? [];
    assertOperable(context, access);
    return { row, access };
  });
}

export async function setUserStatus(
  context: AdminContext,
  ids: readonly number[],
  status: string,
): Promise<number> {
  const next = status === 'disable' ? 'disable' : 'enable';
  const targets = await assertBatchOperable(context, ids);

  if (next === 'disable') {
    const supers = targets.filter((item) => isSuperAccess(item.access)).length;
    if (supers > 0 && supers >= (await countSupers())) {
      throw new ApiError('不能停用最后一个超级管理员');
    }
  }

  const pool = getPool();
  const targetIds = targets.map((item) => item.row.id);
  const [result] = await pool.query<ResultSetHeader>(
    'UPDATE `user` SET `status`=?,`update_time`=? WHERE `id` IN (?)',
    [next, nowSeconds(), targetIds],
  );
  if (next === 'disable') await revokeTokens(targetIds);
  return result.affectedRows;
}

export async function resetUserPassword(
  context: AdminContext,
  id: number,
  password: string,
): Promise<void> {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    throw new ApiError(`密码至少 ${PASSWORD_MIN_LENGTH} 位`);
  }
  const { row, access } = await loadTarget(id);
  await assertUsersInScope(context, [row]);
  assertOperable(context, access);

  const pool = getPool();
  // 这串密码是**管理员设定并转达**的，等于已经过了一次别人的手/聊天窗口，
  // 因此标记「下次登录必须改密」：管理员的方便不能以长期共享凭据为代价。
  const [result] = await pool.query<ResultSetHeader>(
    'UPDATE `user` SET `password`=?,`login_failure`=0,`must_change_password`=1,`update_time`=? WHERE `id`=?',
    [await hashPassword(password), nowSeconds(), id],
  );
  if (result.affectedRows === 0) throw new ApiError('账号不存在');
  await revokeTokens([id]);
}

export async function deleteUsers(context: AdminContext, ids: readonly number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const targets = await assertBatchOperable(context, ids);

  const supers = targets.filter((item) => isSuperAccess(item.access)).length;
  if (supers > 0 && supers >= (await countSupers())) {
    throw new ApiError('不能删除最后一个超级管理员');
  }

  const targetIds = targets.map((item) => item.row.id);
  const pool = getPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query('DELETE FROM `user_role` WHERE `user_id` IN (?)', [targetIds]);
    await connection.query('DELETE FROM `user_department` WHERE `user_id` IN (?)', [targetIds]);
    await connection.query('DELETE FROM `token` WHERE `type` IN (?,?) AND `user_id` IN (?)', [
      TOKEN_TYPE_ADMIN,
      TOKEN_TYPE_ADMIN_REFRESH,
      targetIds,
    ]);
    const [result] = await connection.query<ResultSetHeader>(
      'DELETE FROM `user` WHERE `id` IN (?)',
      [targetIds],
    );
    await connection.commit();
    return result.affectedRows;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
