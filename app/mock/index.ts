/**
 * 演示站的接口实现（内存版）。
 *
 * 静态站（GitHub Pages）上既没有 Nitro 也没有数据库，`/api/**` 全部 404。
 * 这里在**请求器一层**把 URL 拦下来，返回与真实后端同形状的 `{ code, msg, data }`：
 *   · 页面代码一行都不用改，它们看到的仍然是 `apiFetch` 包装过的 data；
 *   · 新增/编辑/删除改的是 `demoState` 里的数组，刷新页面即复原；
 *   · 分页、筛选、排序、`published` 这类派生字段都在这里算，和真机行为尽量一致。
 *
 * 没实现的接口会返回 `code: 404`，请求器会把它抛成 `ApiRequestError` 并带上
 * 「演示环境未实现该接口」—— 看到这句就说明该补一条路由，而不是让人对着空白页猜。
 */
import type {
  AdminInfo,
  AdminLogItem,
  AdminRule,
  ApiEnvelope,
  DepartmentItem,
  InitPayload,
  PositionItem,
  NoticeItem,
  RoleItem,
  UserItem,
  UserListResult,
} from '../types/permission';
import type { LanguageEntryResult, LanguageOverview } from '../types/language';
import type { SalaryListResult } from '../types/salary';
import type {
  ListResult,
  LoginLogItem,
  OnlineListResult,
  OnlineSession,
  OperationLogItem,
} from '../types/monitor';
import type { SelfProfile } from '../services/profile';
import type { SystemConfig } from '../services/system-config';
import {
  ago,
  buildAuthNode,
  buildConfig,
  buildMenuTree,
  buildOperationDetail,
  buildProfile,
  buildRuleTree,
  currentUser,
  demoState,
  departmentSubtree,
  now,
} from './data';

type Query = Record<string, unknown>;
type Body = Record<string, unknown>;

interface Ctx {
  path: string;
  params: Record<string, string>;
  query: Query;
  body: Body;
}

type Handler = (ctx: Ctx) => ApiEnvelope<unknown>;

interface Route {
  method: 'GET' | 'POST' | 'DELETE';
  /** `:id` 占位，按顺序匹配到的值塞进 ctx.params */
  path: string;
  handler: Handler;
}

/** 演示环境里所有上传都返回这张 1×1 的透明图，避免静态站上出现破图。 */
const DEMO_IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

const ok = <T>(data: T): ApiEnvelope<T> => ({ code: 200, msg: 'ok', data });
const fail = (msg: string, code = 400): ApiEnvelope<never> => ({ code, msg, data: undefined as never });

/**
 * 演示站是**只读**的。
 *
 * 点开演示站的人只是来看界面的。任何一次「保存」如果真在内存里生效，他会以为
 * 数据被改了，而刷新之后又全回来 —— 那比直接拒绝更容易误解，所以写操作一律
 * 回一句「演示环境，不允许操作」。页面本来就在 catch 里弹 error.message，
 * 不需要每个页面各写一遍提示逻辑。
 *
 * 放行的只有「进得来、待得住」必需的几个写接口：登录、退出、换发 token。
 * 其余写处理器仍留在下面的路由表里 —— 它们与真实接口一一对应，将来想放开
 * 某个操作（例如允许体验「新增用户」），往这个集合里加一条就行。
 */
const DEMO_WRITE_ALLOWED = new Set([
  'POST /api/auth/login',
  'POST /api/admin/login',
  'POST /api/admin/logout',
  'POST /api/admin/refresh-token',
]);

/**
 * 只读提示的语言跟 `<html lang>` 走：mock 不在组件上下文里，拿不到
 * `useI18n()` 的 composer；而 @nuxtjs/i18n 在服务端渲染和切换语言时都会写这个属性。
 */
function demoReadonlyMessage(): string {
  const lang = import.meta.client ? document.documentElement.lang : '';
  return lang.toLowerCase().startsWith('en')
    ? 'Demo environment: data is read-only.'
    : '演示环境，不允许操作';
}

// --- 入参取值 --------------------------------------------------------------

function str(query: Query, key: string): string {
  const value = query[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

function num(query: Query, key: string, fallback: number): number {
  const value = Number(query[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function bodyStr(body: Body, key: string): string {
  const value = body[key];
  return typeof value === 'string' ? value : '';
}

function bodyNum(body: Body, key: string): number {
  const value = Number(body[key]);
  return Number.isFinite(value) ? value : 0;
}

function bodyList(body: Body, key: string): number[] {
  const value = body[key];
  if (!Array.isArray(value)) return [];
  return value.map((item) => Number(item)).filter((item) => Number.isFinite(item));
}

/** 金额：空 / 没传 = 未填写（null）；0 元是有效值，不能和「没填」混成同一个。 */
function salaryOf(body: Body, key: string): number | null {
  const value = body[key];
  if (value === null || value === undefined || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function paginate<T>(list: readonly T[], page: number, limit: number): { rows: T[]; page: number; limit: number } {
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  const start = (page - 1) * safeLimit;
  return { rows: list.slice(start, start + safeLimit), page, limit: safeLimit };
}

// --- 派生数据 --------------------------------------------------------------

/** 当前登录人可见的规则 id（超管 = 全部；其余按角色并集）。 */
function grantedRules(): AdminRule[] {
  const user = currentUser();
  if (user?.isSuper) return demoState.rules;
  const ids = new Set<number>();
  for (const role of user?.roles ?? []) {
    const found = demoState.roles.find((item) => item.id === role.id);
    for (const id of found?.rules ?? []) ids.add(id);
  }
  return demoState.rules.filter((rule) => ids.has(rule.id));
}

function adminInfo(): AdminInfo {
  const user = currentUser();
  const rules = grantedRules();
  return {
    id: user?.id ?? 1,
    username: user?.username ?? 'super',
    nickname: user?.nickname ?? '超级管理员',
    avatar: user?.avatar ?? '',
    email: user?.email ?? '',
    mobile: user?.mobile ?? '',
    motto: user?.motto ?? '',
    status: user?.status ?? 'enable',
    lastLoginTime: user?.lastLoginTime ?? 0,
    lastLoginIp: user?.lastLoginIp ?? '',
    super: Boolean(user?.isSuper),
    // 演示站不模拟「初始口令未改」：否则一点登录就被送去改密页。
    mustChangePassword: false,
    departmentId: user?.departmentId ?? 0,
    rules: rules.map((rule) => String(rule.id)),
    roles: (user?.roles ?? []).map((role) => ({ id: role.id, name: role.name })),
  };
}

function initPayload(): InitPayload {
  const rules = grantedRules();
  return {
    adminInfo: adminInfo(),
    menus: buildMenuTree(rules),
    authNode: buildAuthNode(rules),
    authNames: rules.map((rule) => rule.name),
  };
}

/** 用户列表里 `self` 跟着「谁登录了」走，登录页换账号后列表标记才对得上。 */
function markSelf(users: readonly UserItem[]): UserItem[] {
  const me = currentUser();
  return users.map((user) => ({ ...user, self: user.id === me?.id, operable: user.id !== me?.id }));
}

/** 与后端 user-service 的规则保持一致：列表只展示脱敏值。 */
function maskBankAccount(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return '****';
  return `**** **** **** ${value.slice(-4)}`;
}

function maskBankCode(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return '****';
  return `${'*'.repeat(Math.min(8, value.length - 4))}${value.slice(-4)}`;
}

/** 身份证：保留前 6 后 4，与后端 maskIdCard 一致。已掩码的值原样返回。 */
function maskIdCard(value: string | undefined): string {
  const text = (value ?? '').trim();
  if (!text) return '';
  if (text.includes('*') || text.length < 10) return text || '****';
  return `${text.slice(0, 6)}********${text.slice(-4)}`;
}

/** 列表 / 筛选结果统一脱敏，完整值只从 `/api/admin/users/bank` 取。 */
function maskBankFields(user: UserItem): UserItem {
  return {
    ...user,
    bankAccount: maskBankAccount(user.bankAccount),
    bankCode: maskBankCode(user.bankCode),
    idCard: maskIdCard(user.idCard),
  };
}

function sortedNotices(): NoticeItem[] {
  return [...demoState.notices].sort(
    (a, b) => b.isTop - a.isTop || b.createTime - a.createTime || b.id - a.id,
  );
}

function visibleNotices(): NoticeItem[] {
  const ts = now();
  return sortedNotices().filter(
    (item) => item.status === 1 && (item.publishTime === 0 || item.publishTime <= ts),
  );
}

/** 点分 key 展开成 vue-i18n 需要的嵌套结构。 */
function nestMessages(flat: ReadonlyArray<[string, string]>): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [key, value] of flat) {
    const parts = key.split('.');
    let cursor = root;
    for (const part of parts.slice(0, -1)) {
      const next = cursor[part];
      if (!next || typeof next !== 'object') cursor[part] = {};
      cursor = cursor[part] as Record<string, unknown>;
    }
    const last = parts[parts.length - 1];
    if (last) cursor[last] = value;
  }
  return root;
}

function languageOverview(): LanguageOverview {
  const modules = [...new Set(demoState.entries.map((entry) => entry.module))];
  return {
    languages: demoState.languages,
    modules,
    total: demoState.entries.length,
    entryCounts: {
      system: demoState.entries.filter((entry) => entry.type === 'system').length,
      custom: demoState.entries.filter((entry) => entry.type === 'custom').length,
    },
  };
}

function deleteById<T extends { id: number }>(list: T[], id: number): boolean {
  const index = list.findIndex((item) => item.id === id);
  if (index < 0) return false;
  list.splice(index, 1);
  return true;
}

/**
 * 登录：演示环境不校验密码，任何密码都能进 —— 点开演示站的人不该先猜密码。
 * 登录名 / 手机号 / 邮箱都能匹配；认不出来时退回超管，保证「随便填一个也能看到完整界面」。
 */
function loginResponse(body: Body): ApiEnvelope<unknown> {
  const identifier = bodyStr(body, 'userName').trim().toLowerCase();
  const user =
    demoState.users.find(
      (item) =>
        item.username.toLowerCase() === identifier ||
        (Boolean(item.mobile) && item.mobile.toLowerCase() === identifier) ||
        (Boolean(item.email) && item.email.toLowerCase() === identifier),
    ) ?? demoState.users[0];
  if (!user) return fail('演示数据缺失');
  demoState.currentUsername = user.username;
  user.lastLoginTime = now();
  demoState.profile = buildProfile(user);
  return ok({
    token: 'demo-token',
    refreshToken: 'demo-refresh-token',
    expireTime: now() + 7200,
    refreshExpireTime: now() + 7 * 86_400,
    adminInfo: adminInfo(),
  });
}

// --- 路由表 ----------------------------------------------------------------

const routes: Route[] = [
  // 身份
  { method: 'POST', path: '/api/auth/login', handler: ({ body }) => loginResponse(body) },
  { method: 'POST', path: '/api/admin/login', handler: ({ body }) => loginResponse(body) },
  {
    method: 'POST',
    path: '/api/admin/logout',
    handler: () => {
      demoState.currentUsername = '';
      return ok(true);
    },
  },
  {
    method: 'POST',
    path: '/api/admin/refresh-token',
    handler: () => ok({ token: 'demo-token', refreshToken: 'demo-refresh-token' }),
  },
  { method: 'GET', path: '/api/admin/init', handler: () => ok(initPayload()) },
  {
    method: 'GET',
    path: '/api/admin/session/ping',
    handler: () => ok({ userId: currentUser()?.id ?? 1, serverTime: now() }),
  },

  // 公开接口（登录页 / 注册页 / 忘记密码）
  { method: 'GET', path: '/api/auth/login-config', handler: () => ok(demoState.config.login) },
  {
    method: 'GET',
    path: '/api/auth/departments',
    handler: () =>
      ok({
        list: demoState.departments.map(({ id, pid, name }) => ({ id, pid, name })),
      }),
  },
  {
    method: 'POST',
    path: '/api/auth/register',
    handler: ({ body }) => {
      const userName = bodyStr(body, 'userName') || 'demo';
      return ok({ userId: String(Date.now()), userName });
    },
  },
  {
    method: 'POST',
    path: '/api/auth/password-code',
    handler: ({ body }) => {
      // 与真实接口同口径：登录名 / 邮箱都能找人，没绑邮箱或未绑定用户要明说。
      const account = bodyStr(body, 'account').trim().toLowerCase();
      const isEmail = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(account);
      const user = demoState.users.find(
        (item) =>
          item.username.toLowerCase() === account ||
          (Boolean(item.email) && item.email.toLowerCase() === account),
      );
      if (!user) {
        return fail(
          isEmail ? '该邮箱未绑定用户，请检查后重试' : '该账号不存在，请检查后重试',
          isEmail ? 441 : 404,
        );
      }
      if (!user.email) {
        return fail('该账号未绑定邮箱，无法发送验证码，请联系管理员', 440);
      }
      return ok({ expiresIn: 300, cooldown: 60, delivery: 'email' });
    },
  },
  {
    method: 'POST',
    path: '/api/auth/password-reset',
    handler: ({ body }) => ok({ userName: bodyStr(body, 'account') || 'super' }),
  },

  // 站点配置 / 运行期语言
  {
    method: 'GET',
    path: '/api/site',
    handler: () => {
      const { site, environment, seo } = demoState.config;
      return ok({ ...site, environment: { ...environment }, seo: { ...seo } });
    },
  },
  {
    method: 'GET',
    path: '/api/i18n/locales',
    handler: () => {
      const enabled = demoState.languages.filter((item) => item.status === 1);
      return ok({
        defaultLocale: enabled.find((item) => item.isDefault)?.code ?? 'zh',
        locales: enabled
          .slice()
          .sort((a, b) => b.weigh - a.weigh)
          .map((item) => ({
            code: item.code,
            name: item.name,
            nativeName: item.nativeName,
            weigh: item.weigh,
            isDefault: item.isDefault,
          })),
      });
    },
  },
  {
    method: 'GET',
    path: '/api/i18n/messages',
    handler: () => {
      const enabled = demoState.languages.filter((item) => item.status === 1);
      const messages: Record<string, Record<string, unknown>> = {};
      for (const language of enabled) {
        messages[language.code] = nestMessages(
          demoState.entries.map((entry) => [entry.key, entry.values[language.code] ?? '']),
        );
      }
      return ok({ messages });
    },
  },

  // 账号
  {
    method: 'GET',
    path: '/api/admin/users/list',
    handler: ({ query }): ApiEnvelope<UserListResult> => {
      const keyword = str(query, 'keyword').trim().toLowerCase();
      const status = str(query, 'status');
      const gender = str(query, 'gender');
      const departmentId = num(query, 'departmentId', 0);
      const roleId = num(query, 'roleId', 0);
      const excludeRoleId = num(query, 'excludeRoleId', 0);
      const excludeSelf = query.excludeSelf === true || query.excludeSelf === 'true';

      let list = markSelf(demoState.users);
      if (departmentId) {
        const scope = departmentSubtree(departmentId);
        // 与主项目一致：额外勾选的项目落在子树里的人也要能被筛出来。
        list = list.filter(
          (user) => scope.has(user.departmentId) || user.departmentIds.some((id) => scope.has(id)),
        );
      }
      if (keyword) {
        list = list.filter((user) =>
          [user.username, user.nickname, user.email, user.mobile].some((value) =>
            value.toLowerCase().includes(keyword),
          ),
        );
      }
      if (status) list = list.filter((user) => user.status === status);
      if (gender) list = list.filter((user) => user.gender === gender);
      if (roleId) list = list.filter((user) => user.roles.some((role) => role.id === roleId));
      if (excludeRoleId) {
        list = list.filter((user) => !user.roles.some((role) => role.id === excludeRoleId));
      }
      if (excludeSelf) {
        const me = currentUser();
        list = list.filter((user) => user.id !== me?.id);
      }

      const { rows, page, limit } = paginate(list, num(query, 'page', 1), num(query, 'limit', 10));
      return ok({
        list: rows.map(maskBankFields),
        total: list.length,
        allTotal: demoState.users.length,
        page,
        limit,
      });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/users/add',
    handler: ({ body }) => {
      const id = demoState.seq.user++;
      const roleIds = bodyList(body, 'roles');
      const departmentIds = bodyList(body, 'departmentIds');
      const departmentId = departmentIds[0] ?? bodyNum(body, 'departmentId');
      const namesOf = (ids: number[]): string =>
        ids
          .map((id) => demoState.departments.find((item) => item.id === id)?.name ?? '')
          .filter(Boolean)
          .join('、');
      demoState.users.push({
        id,
        username: bodyStr(body, 'username') || `demo${id}`,
        departmentId,
        departmentIds,
        departmentName: namesOf(departmentIds) || '未分配',
        nickname: bodyStr(body, 'nickname') || `演示账号${id}`,
        position: bodyStr(body, 'position'),
        attendanceSalary: salaryOf(body, 'attendanceSalary'),
        actualSalary: salaryOf(body, 'actualSalary'),
        resignDate: bodyStr(body, 'resignDate'),
        bankName: bodyStr(body, 'bankName'),
        bankAccount: bodyStr(body, 'bankAccount'),
        bankCode: bodyStr(body, 'bankCode'),
        avatar: '',
        email: bodyStr(body, 'email'),
        mobile: bodyStr(body, 'mobile'),
        idCard: bodyStr(body, 'idCard'),
        motto: bodyStr(body, 'motto'),
        gender: bodyStr(body, 'gender') || 'unknown',
        status: bodyStr(body, 'status') || 'enable',
        loginFailure: 0,
        lastLoginTime: 0,
        lastLoginIp: '',
        createTime: now(),
        roles: roleIds.map((roleId) => ({
          id: roleId,
          name: demoState.roles.find((role) => role.id === roleId)?.name ?? '普通用户',
        })),
        isSuper: roleIds.includes(1),
        operable: true,
        self: false,
      });
      refreshRoleCounts();
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/users/edit',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      const user = demoState.users.find((item) => item.id === id);
      if (!user) return fail('账号不存在');
      const departmentIds = bodyList(body, 'departmentIds');
      const departmentId = departmentIds[0] ?? bodyNum(body, 'departmentId');
      const roleIds = bodyList(body, 'roles');
      user.username = bodyStr(body, 'username') || user.username;
      user.nickname = bodyStr(body, 'nickname') || user.nickname;
      user.position = bodyStr(body, 'position');
      // 与真实后端一致：没传 = 保留原值，显式传 null / 空串才清空。
      if (body && 'attendanceSalary' in body) {
        user.attendanceSalary = salaryOf(body, 'attendanceSalary');
      }
      if (body && 'actualSalary' in body) {
        user.actualSalary = salaryOf(body, 'actualSalary');
      }
      if (body && 'resignDate' in body) user.resignDate = bodyStr(body, 'resignDate');
      // 与真实后端一致：没传 = 保留原值，传空串才清空。
      if (body && 'bankName' in body) user.bankName = bodyStr(body, 'bankName');
      if (body && 'bankAccount' in body) user.bankAccount = bodyStr(body, 'bankAccount');
      if (body && 'bankCode' in body) user.bankCode = bodyStr(body, 'bankCode');
      if (body && 'idCard' in body) user.idCard = bodyStr(body, 'idCard');
      user.email = bodyStr(body, 'email');
      user.mobile = bodyStr(body, 'mobile');
      user.motto = bodyStr(body, 'motto');
      user.gender = bodyStr(body, 'gender') || user.gender;
      user.status = bodyStr(body, 'status') || user.status;
      user.departmentId = departmentId;
      user.departmentIds = departmentIds;
      user.departmentName =
        departmentIds
          .map((id) => demoState.departments.find((item) => item.id === id)?.name ?? '')
          .filter(Boolean)
          .join('、') || '未分配';
      if (roleIds.length > 0) {
        user.roles = roleIds.map((roleId) => ({
          id: roleId,
          name: demoState.roles.find((role) => role.id === roleId)?.name ?? '普通用户',
        }));
        user.isSuper = roleIds.includes(1);
      }
      refreshRoleCounts();
      return ok({ id });
    },
  },
  {
    // 分配角色：只改角色归属，对应独立的 system/user/assignRole 节点。
    method: 'POST',
    path: '/api/admin/users/roles',
    // 单条（id）与批量（ids + mode）共用：批量只多做一次「合并 or 覆盖」。
    handler: ({ body }) => {
      const ids = body.ids === undefined ? [bodyNum(body, 'id')] : bodyList(body, 'ids');
      if (ids.length === 0) return fail('请先选择账号');
      const roleIds = bodyList(body, 'roles');
      if (roleIds.length === 0) return fail('至少需要一个角色');
      const append = bodyStr(body, 'mode') === 'append';
      let updated = 0;
      for (const id of ids) {
        const user = demoState.users.find((item) => item.id === id);
        if (!user) continue;
        const nextIds = append
          ? [...new Set([...user.roles.map((role) => role.id), ...roleIds])]
          : roleIds;
        user.roles = nextIds.map((roleId) => ({
          id: roleId,
          name: demoState.roles.find((role) => role.id === roleId)?.name ?? '普通用户',
        }));
        user.isSuper = nextIds.includes(1);
        updated += 1;
      }
      refreshRoleCounts();
      return ok({ id: ids[0], updated });
    },
  },
  {
    // 分配项目：只改项目归属，主项目取多选的第一项。
    method: 'POST',
    path: '/api/admin/users/departments',
    handler: ({ body }) => {
      const ids = body.ids === undefined ? [bodyNum(body, 'id')] : bodyList(body, 'ids');
      if (ids.length === 0) return fail('请先选择账号');
      const departmentIds = bodyList(body, 'departmentIds');
      if (bodyStr(body, 'mode') === 'append' && departmentIds.length === 0) {
        return fail('请选择要追加的项目');
      }
      let updated = 0;
      for (const id of ids) {
        const user = demoState.users.find((item) => item.id === id);
        if (!user) continue;
        // 追加把新项目补在后面：项目顺序就是「谁是主项目」，不能因为追加把它改掉。
        const nextIds =
          bodyStr(body, 'mode') === 'append'
            ? [...new Set([...user.departmentIds, ...departmentIds])]
            : departmentIds;
        user.departmentId = nextIds[0] ?? 0;
        user.departmentIds = nextIds;
        user.departmentName =
          nextIds
            .map((deptId) => demoState.departments.find((item) => item.id === deptId)?.name ?? '')
            .filter(Boolean)
            .join('、') || '未分配';
        updated += 1;
      }
      return ok({ id: ids[0], updated });
    },
  },
  {
    // 列表只给脱敏值，完整银行信息按需单条取（真实后端会写操作日志）。
    method: 'POST',
    path: '/api/admin/users/bank',
    handler: ({ body }) => {
      const user = demoState.users.find((item) => item.id === bodyNum(body, 'id'));
      if (!user) return fail('账号不存在');
      return ok({
        bankName: user.bankName,
        bankAccount: user.bankAccount,
        bankCode: user.bankCode,
        idCard: user.idCard ?? '',
      });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/users/del',
    handler: ({ body }) => {
      const ids = bodyList(body, 'ids');
      const before = demoState.users.length;
      demoState.users = demoState.users.filter((user) => !ids.includes(user.id));
      refreshRoleCounts();
      return ok({ deleted: before - demoState.users.length });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/users/status',
    handler: ({ body }) => {
      const ids = bodyList(body, 'ids');
      const status = bodyStr(body, 'status') === 'disable' ? 'disable' : 'enable';
      let updated = 0;
      for (const user of demoState.users) {
        if (!ids.includes(user.id)) continue;
        user.status = status;
        updated += 1;
      }
      return ok({ updated });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/users/reset-password',
    handler: ({ body }) => ok({ id: bodyNum(body, 'id') }),
  },
  // 导入 / 导出在静态站上没有意义：拉不到库也写不进去，给一句人话比 404 好。
  {
    method: 'GET',
    path: '/api/admin/users/export',
    handler: () => fail('演示环境不支持导出，请部署后再使用'),
  },
  {
    method: 'GET',
    path: '/api/admin/users/import-template',
    handler: () => fail('演示环境不支持下载导入模板，请部署后再使用'),
  },
  {
    method: 'POST',
    path: '/api/admin/users/import',
    handler: () => fail('演示环境不支持导入账号，请部署后再使用'),
  },

  // 工资表：数据就是账号上的两个工资字段，筛选口径（项目范围 / 关键字 / 定薪状态）
  // 与真实后端保持一致，免得演示站和线上看起来是两个页面。
  {
    method: 'GET',
    path: '/api/admin/salary/list',
    handler: ({ query }): ApiEnvelope<SalaryListResult> => {
      const keyword = str(query, 'keyword').trim().toLowerCase();
      const departmentId = num(query, 'departmentId', 0);
      const salaryState = str(query, 'state');

      let users = demoState.users;
      if (departmentId) {
        const scope = departmentSubtree(departmentId);
        users = users.filter(
          (user) => scope.has(user.departmentId) || user.departmentIds.some((id) => scope.has(id)),
        );
      }
      if (keyword) {
        users = users.filter((user) =>
          [user.username, user.nickname].some((value) => value.toLowerCase().includes(keyword)),
        );
      }
      if (salaryState === 'set') {
        users = users.filter((user) => user.attendanceSalary !== null || user.actualSalary !== null);
      } else if (salaryState === 'unset') {
        users = users.filter((user) => user.attendanceSalary === null && user.actualSalary === null);
      }

      // 要显示「实际工资 / 扣除工资」列吗？按**筛选后的全量**判断，而不是这一页 —— 与后端一致。
      const actualSalaryInUse = users.some((user) => user.actualSalary !== null);
      const deductionSalaryInUse = users.some((user) => user.deductionSalary != null);

      const { rows, page, limit } = paginate(users, num(query, 'page', 1), num(query, 'limit', 20));
      return ok({
        list: rows.map((user) => ({
          id: user.id,
          nickname: user.nickname,
          departmentName: user.departmentName,
          position: user.position,
          attendanceSalary: user.attendanceSalary,
          actualSalary: user.actualSalary,
          deductionSalary: user.deductionSalary ?? null,
          // 演示站没有打卡明细（工时来自真实库的 attendance_day），
          // 工时给 0、最终工资留空，页面上显示「—」而不是编一个数字。
          monthHours: 0,
          monthDays: 0,
          finalSalary: null,
          actualFinalSalary: null,
          diff: null,
          paid: false,
          resignDate: user.resignDate ?? '',
          status: user.status,
        })),
        total: users.length,
        page,
        limit,
        actualSalaryInUse,
        deductionSalaryInUse,
      });
    },
  },
  {
    // 最终差价：演示站没有打卡与离职数据，给一张空表即可，
    // 空态文案会说明「没有需要补差价的离职员工」。
    method: 'GET',
    path: '/api/admin/salary/diff',
    handler: () => ok({ rows: [], months: [], totalDiff: 0, totalDays: 0 }),
  },
  {
    method: 'GET',
    path: '/api/admin/salary/export',
    handler: () => fail('演示环境不支持导出工资表，请部署后再使用'),
  },
  {
    // 工资设置弹窗：演示站按项目筛一遍账号，保存走只读闸门。
    method: 'GET',
    path: '/api/admin/salary/wages',
    handler: ({ query }) => {
      const departmentId = num(query, 'departmentId', 0);
      const scope = departmentId ? departmentSubtree(departmentId) : null;
      const users = scope
        ? demoState.users.filter(
            (user) => scope.has(user.departmentId) || user.departmentIds.some((id) => scope.has(id)),
          )
        : demoState.users;
      return ok({
        list: users.map((user) => ({
          id: user.id,
          nickname: user.nickname,
          departmentName: user.departmentName,
          position: user.position,
          attendanceSalary: user.attendanceSalary,
          actualSalary: user.actualSalary,
          deductionSalary: user.deductionSalary ?? null,
          status: user.status,
        })),
        total: users.length,
      });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/salary/wages',
    handler: () => fail(demoReadonlyMessage()),
  },
  {
    // 发放月份：演示站不记状态，给最近 12 个月的未发放列表，弹窗能正常打开。
    method: 'GET',
    path: '/api/admin/salary/payout',
    handler: () => {
      const base = new Date();
      const list = Array.from({ length: 12 }, (_, index) => {
        const date = new Date(base.getFullYear(), base.getMonth() - index, 1);
        const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
        return { month, paid: false, paidTime: 0, operatorName: '' };
      });
      return ok({ list });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/salary/payout',
    handler: () => fail(demoReadonlyMessage()),
  },
  {
    // 工资页的项目筛选：真实后端走 business/salary 节点，演示站直接给部门表。
    method: 'GET',
    path: '/api/admin/salary/projects',
    handler: () => ok({ list: demoState.departments, total: demoState.departments.length }),
  },
  {
    // 导出模板：演示站不存文件，设置面板给一个空列表即可。
    method: 'GET',
    path: '/api/admin/salary/templates',
    handler: () => ok({ list: [] }),
  },
  {
    method: 'POST',
    path: '/api/admin/salary/templates',
    handler: () => fail(demoReadonlyMessage()),
  },
  {
    method: 'DELETE',
    path: '/api/admin/salary/templates',
    handler: () => fail(demoReadonlyMessage()),
  },

  // 考勤页的项目 / 人员下拉：同样绕开系统管理节点，用部门表与账号表拼出来。
  {
    method: 'GET',
    path: '/api/admin/attendance/projects',
    handler: () => ok({ list: demoState.departments, total: demoState.departments.length }),
  },
  {
    method: 'GET',
    path: '/api/admin/attendance/members',
    handler: () => {
      const list = demoState.users
        .filter((user) => user.status === 'enable')
        .map((user) => ({
          id: user.id,
          nickname: user.nickname,
          departmentIds: [user.departmentId, ...user.departmentIds].filter((id) => id > 0),
        }));
      return ok({ list, total: list.length });
    },
  },

  // 离职扣除：演示站没有打卡明细（考勤报表要真库），所以只回人身上的字段 + 空打卡，
  // 日历上不会凭空出现扣除标记，但页面能正常打开、弹窗也能填。
  {
    method: 'GET',
    path: '/api/admin/attendance/deduction',
    handler: ({ query }) => {
      const userId = num(query, 'userId', 0);
      const user = demoState.users.find((item) => item.id === userId);
      if (!user) return fail('账号不存在');
      return ok({
        userId,
        amount: null,
        dailyWage: user.attendanceSalary,
        days: [],
      });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/attendance/deduction',
    handler: () => fail(demoReadonlyMessage()),
  },

  // 角色
  {
    // 账号表单 / 分配角色弹窗用的下拉：只给 id + 名字，且按「可分配」过滤。
    method: 'GET',
    path: '/api/admin/roles/assignable',
    handler: () => {
      refreshRoleCounts();
      const list = demoState.roles
        .filter((role) => role.status === 1 && role.userAssignable)
        .map((role) => ({ id: role.id, name: role.name, pid: role.pid }));
      return ok({ list, total: list.length });
    },
  },
  {
    method: 'GET',
    path: '/api/admin/roles/list',
    handler: () => {
      refreshRoleCounts();
      return ok({ list: demoState.roles, total: demoState.roles.length, super: true });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/roles/add',
    handler: ({ body }) => {
      const id = demoState.seq.role++;
      const role: RoleItem = {
        id,
        pid: bodyNum(body, 'pid'),
        name: bodyStr(body, 'name') || `演示角色${id}`,
        code: bodyStr(body, 'code') || `demo_${id}`,
        rules: bodyList(body, 'rules'),
        isSuper: false,
        status: bodyNum(body, 'status') || 1,
        memberCount: 0,
        assignable: true,
        userAssignable: true,
        createTime: now(),
        updateTime: now(),
      };
      demoState.roles.push(role);
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/roles/edit',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      const role = demoState.roles.find((item) => item.id === id);
      if (!role) return fail('角色不存在');
      role.name = bodyStr(body, 'name') || role.name;
      role.code = bodyStr(body, 'code') || role.code;
      role.pid = bodyNum(body, 'pid');
      role.status = bodyNum(body, 'status') || role.status;
      role.rules = bodyList(body, 'rules');
      role.updateTime = now();
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/roles/del',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      if (!deleteById(demoState.roles, id)) return fail('角色不存在');
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/roles/users',
    handler: ({ body }) => {
      const roleId = bodyNum(body, 'id');
      const userIds = bodyList(body, 'userIds');
      const action = bodyStr(body, 'action');
      const role = demoState.roles.find((item) => item.id === roleId);
      if (!role) return fail('角色不存在');
      let affected = 0;
      for (const user of demoState.users) {
        if (!userIds.includes(user.id)) continue;
        const joined = user.roles.some((item) => item.id === roleId);
        if (action === 'add' && !joined) {
          user.roles.push({ id: role.id, name: role.name });
          affected += 1;
        }
        if (action === 'remove' && joined) {
          user.roles = user.roles.filter((item) => item.id !== roleId);
          affected += 1;
        }
      }
      refreshRoleCounts();
      return ok({ affected });
    },
  },

  // 权限节点
  {
    method: 'GET',
    path: '/api/admin/rules/list',
    handler: () => {
      const rules = demoState.rules;
      return ok({
        list: rules,
        tree: buildRuleTree(rules),
        total: rules.length,
        super: Boolean(currentUser()?.isSuper),
        enabled: rules.filter((rule) => rule.status === 1),
      });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/rules/add',
    handler: ({ body }) => {
      const id = demoState.seq.rule++;
      demoState.rules.push({
        id,
        pid: bodyNum(body, 'pid'),
        name: bodyStr(body, 'name') || `demo/rule${id}`,
        title: bodyStr(body, 'title') || '演示节点',
        path: bodyStr(body, 'path'),
        icon: bodyStr(body, 'icon'),
        type: (bodyStr(body, 'type') || 'menu') as AdminRule['type'],
        keepalive: bodyNum(body, 'keepalive'),
        menu_type: bodyStr(body, 'menu_type') || 'menu',
        url: bodyStr(body, 'url'),
        component: bodyStr(body, 'component'),
        extend: '',
        remark: bodyStr(body, 'remark'),
        weigh: bodyNum(body, 'weigh'),
        status: bodyNum(body, 'status') || 1,
        children: [],
      });
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/rules/edit',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      const rule = demoState.rules.find((item) => item.id === id);
      if (!rule) return fail('节点不存在');
      rule.pid = bodyNum(body, 'pid');
      rule.name = bodyStr(body, 'name') || rule.name;
      rule.title = bodyStr(body, 'title') || rule.title;
      rule.path = bodyStr(body, 'path');
      rule.icon = bodyStr(body, 'icon');
      rule.type = (bodyStr(body, 'type') || rule.type) as AdminRule['type'];
      rule.weigh = bodyNum(body, 'weigh');
      rule.status = bodyNum(body, 'status') || rule.status;
      rule.remark = bodyStr(body, 'remark');
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/rules/del',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      if (!deleteById(demoState.rules, id)) return fail('节点不存在');
      // 子节点跟着删，避免菜单里留下一批孤儿
      demoState.rules = demoState.rules.filter((rule) => rule.pid !== id);
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/rules/sortable',
    handler: ({ body }) => {
      const weights = body.weights;
      let updated = 0;
      if (Array.isArray(weights)) {
        for (const item of weights) {
          const row = item as { id?: number; weigh?: number };
          const rule = demoState.rules.find((entry) => entry.id === Number(row.id));
          if (!rule) continue;
          rule.weigh = Number(row.weigh ?? rule.weigh);
          updated += 1;
        }
      }
      return ok({ updated });
    },
  },

  // 部门
  {
    method: 'GET',
    path: '/api/admin/departments/list',
    handler: () => {
      refreshDepartmentCounts();
      return ok({ list: demoState.departments, total: demoState.departments.length });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/departments/add',
    handler: ({ body }) => {
      const id = demoState.seq.department++;
      const dept: DepartmentItem = {
        id,
        pid: bodyNum(body, 'pid'),
        name: bodyStr(body, 'name') || `新项目${id}`,
        leader: bodyStr(body, 'leader'),
        phone: bodyStr(body, 'phone'),
        weigh: bodyNum(body, 'weigh'),
        // 0 是合法值（新建即停用），不能被 `|| 1` 吃掉；缺省仍然按启用算。
        status: body['status'] === 0 || body['status'] === '0' || body['status'] === false ? 0 : 1,
        userCount: 0,
        createTime: now(),
        updateTime: now(),
      };
      demoState.departments.push(dept);
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/departments/edit',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      const dept = demoState.departments.find((item) => item.id === id);
      if (!dept) return fail('项目不存在');
      dept.pid = bodyNum(body, 'pid');
      dept.name = bodyStr(body, 'name') || dept.name;
      dept.leader = bodyStr(body, 'leader');
      dept.phone = bodyStr(body, 'phone');
      dept.weigh = bodyNum(body, 'weigh');
      dept.status = body['status'] === 0 || body['status'] === '0' || body['status'] === false ? 0 : 1;
      dept.updateTime = now();
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/departments/del',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      if (!deleteById(demoState.departments, id)) return fail('部门不存在');
      return ok({ id });
    },
  },

  // 职位
  {
    method: 'GET',
    path: '/api/admin/positions/tree',
    handler: () => {
      // 演示站按「全量视角」给：所有项目都可维护，不做范围裁剪。
      const list = demoState.departments.map((dept) => ({
        id: dept.id,
        pid: dept.pid,
        name: dept.name,
        weigh: dept.weigh,
        status: dept.status,
        inScope: true,
        positionCount: demoState.positions.filter((item) => item.departmentId === dept.id).length,
      }));
      return ok({ list, total: list.length });
    },
  },
  {
    method: 'GET',
    path: '/api/admin/positions/list',
    handler: ({ query }) => {
      const departmentId = Number(str(query, 'departmentId'));
      const list = demoState.positions
        .filter((item) => item.departmentId === departmentId)
        .sort((a, b) => b.weigh - a.weigh || a.id - b.id);
      return ok({ list, total: list.length });
    },
  },
  {
    // 用户表单的职位下拉：多个项目一次给全，前端按项目分组；只要启用的。
    method: 'GET',
    path: '/api/admin/positions/options',
    handler: ({ query }) => {
      const ids = new Set(
        str(query, 'departmentIds')
          .split(',')
          .map((piece) => Number(piece.trim()))
          .filter((id) => Number.isInteger(id) && id > 0),
      );
      const list = demoState.positions
        .filter((item) => ids.has(item.departmentId) && item.status === 1)
        .sort((a, b) => b.weigh - a.weigh || a.id - b.id);
      return ok({ list, total: list.length });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/positions/add',
    handler: ({ body }) => {
      const departmentId = bodyNum(body, 'departmentId');
      const name = bodyStr(body, 'name').trim();
      if (!name) return fail('职位名称不能为空');
      if (!departmentId) return fail('请选择所属项目');
      const duplicated = demoState.positions.some(
        (item) => item.departmentId === departmentId && item.name === name,
      );
      if (duplicated) return fail('同一项目下已有同名职位');
      const id = demoState.seq.position++;
      const position: PositionItem = {
        id,
        departmentId,
        name,
        weigh: bodyNum(body, 'weigh'),
        status: bodyNum(body, 'status') || 1,
        createTime: now(),
        updateTime: now(),
      };
      demoState.positions.push(position);
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/positions/edit',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      const position = demoState.positions.find((item) => item.id === id);
      if (!position) return fail('职位不存在');
      const name = bodyStr(body, 'name').trim();
      if (!name) return fail('职位名称不能为空');
      const departmentId = bodyNum(body, 'departmentId') || position.departmentId;
      const duplicated = demoState.positions.some(
        (item) => item.id !== id && item.departmentId === departmentId && item.name === name,
      );
      if (duplicated) return fail('同一项目下已有同名职位');
      position.name = name;
      position.departmentId = departmentId;
      position.weigh = bodyNum(body, 'weigh');
      position.status = bodyNum(body, 'status') || position.status;
      position.updateTime = now();
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/positions/del',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      if (!deleteById(demoState.positions, id)) return fail('职位不存在');
      return ok({ id });
    },
  },

  // 通知公告
  {
    method: 'GET',
    path: '/api/admin/notices/list',
    handler: ({ query }) => {
      const keyword = str(query, 'keyword').trim().toLowerCase();
      const category = str(query, 'category');
      const status = str(query, 'status');
      const published = str(query, 'published');

      let list = sortedNotices();
      if (keyword) list = list.filter((item) => item.title.toLowerCase().includes(keyword));
      if (category) list = list.filter((item) => item.category === category);
      if (status) list = list.filter((item) => String(item.status) === status);
      if (published === 'true') list = list.filter((item) => item.published);
      if (published === 'false') list = list.filter((item) => !item.published);
      return ok({ list, total: list.length });
    },
  },
  {
    method: 'GET',
    path: '/api/admin/notices/:id',
    handler: ({ params }) => {
      const id = Number(params.id);
      const notice = demoState.notices.find((item) => item.id === id);
      return notice ? ok(notice) : fail('公告不存在', 404);
    },
  },
  {
    method: 'POST',
    path: '/api/admin/notices/add',
    handler: ({ body }) => {
      const id = demoState.seq.notice++;
      const publishTime = bodyNum(body, 'publishTime');
      demoState.notices.push({
        id,
        title: bodyStr(body, 'title') || '未命名公告',
        category: (bodyStr(body, 'category') || 'notice') as NoticeItem['category'],
        content: bodyStr(body, 'content'),
        publishTime,
        isTop: bodyNum(body, 'isTop'),
        notifyMethod: (bodyStr(body, 'notifyMethod') || 'internal') as NoticeItem['notifyMethod'],
        notifyScope: (bodyStr(body, 'notifyScope') || 'all') as NoticeItem['notifyScope'],
        scopeIds: bodyList(body, 'scopeIds'),
        status: bodyNum(body, 'status') || 1,
        creatorId: currentUser()?.id ?? 1,
        creatorName: currentUser()?.nickname ?? '超级管理员',
        createTime: now(),
        updateTime: now(),
        published: publishTime === 0 || publishTime <= now(),
      });
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/notices/edit',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      const notice = demoState.notices.find((item) => item.id === id);
      if (!notice) return fail('公告不存在');
      const publishTime = bodyNum(body, 'publishTime');
      notice.title = bodyStr(body, 'title') || notice.title;
      notice.category = (bodyStr(body, 'category') || notice.category) as NoticeItem['category'];
      notice.content = bodyStr(body, 'content');
      notice.publishTime = publishTime;
      notice.isTop = bodyNum(body, 'isTop');
      notice.notifyMethod = (bodyStr(body, 'notifyMethod') || notice.notifyMethod) as NoticeItem['notifyMethod'];
      notice.notifyScope = (bodyStr(body, 'notifyScope') || notice.notifyScope) as NoticeItem['notifyScope'];
      notice.scopeIds = bodyList(body, 'scopeIds');
      notice.status = bodyNum(body, 'status') || notice.status;
      notice.updateTime = now();
      notice.published = publishTime === 0 || publishTime <= now();
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/notices/del',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      if (!deleteById(demoState.notices, id)) return fail('公告不存在');
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/notices/upload',
    handler: () => ok({ url: DEMO_IMAGE }),
  },
  {
    method: 'GET',
    path: '/api/notices',
    handler: () => {
      const list = visibleNotices();
      return ok({ list, total: list.length });
    },
  },
  {
    method: 'GET',
    path: '/api/notices/:id',
    handler: ({ params }) => {
      const id = Number(params.id);
      const notice = visibleNotices().find((item) => item.id === id);
      return notice ? ok(notice) : fail('公告不存在或未发布', 404);
    },
  },

  // 操作日志（用户详情抽屉 + 系统日志页共用）
  {
    method: 'GET',
    path: '/api/admin/logs/list',
    handler: ({ query }): ApiEnvelope<ListResult<AdminLogItem>> => {
      const keyword = str(query, 'keyword').toLowerCase();
      const userId = num(query, 'userId', 0);
      let list = demoState.logs;
      if (userId) list = list.filter((item) => item.user_id === userId);
      if (keyword) {
        list = list.filter((item) =>
          [item.username, item.title, item.url].some((value) => value.toLowerCase().includes(keyword)),
        );
      }
      const { rows, page, limit } = paginate(list, num(query, 'page', 1), num(query, 'limit', 10));
      return ok({ list: rows, total: list.length, page, limit });
    },
  },

  // 系统监控
  {
    method: 'GET',
    path: '/api/admin/monitor/online/list',
    handler: ({ query }): ApiEnvelope<OnlineListResult> => {
      const keyword = str(query, 'keyword').toLowerCase();
      const status = str(query, 'status');
      let list: OnlineSession[] = demoState.sessions;
      if (keyword) {
        list = list.filter((item) =>
          [item.username ?? '', item.nickname ?? '', item.ip].some((value) =>
            value.toLowerCase().includes(keyword),
          ),
        );
      }
      if (status) list = list.filter((item) => item.status === status);
      const { rows, page, limit } = paginate(list, num(query, 'page', 1), num(query, 'limit', 10));
      return ok({ list: rows, total: list.length, page, limit, serverTime: now() });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/monitor/online/kick',
    handler: ({ body }) => {
      const sessionId = bodyStr(body, 'sessionId');
      const before = demoState.sessions.length;
      demoState.sessions = demoState.sessions.filter((item) => item.session_id !== sessionId);
      return ok({ revoked: before - demoState.sessions.length });
    },
  },
  {
    method: 'GET',
    path: '/api/admin/monitor/login-logs/list',
    handler: ({ query }): ApiEnvelope<ListResult<LoginLogItem>> => {
      const keyword = str(query, 'keyword').toLowerCase();
      const behavior = str(query, 'behavior');
      const status = str(query, 'status');
      let list = demoState.loginLogs;
      if (keyword) {
        list = list.filter((item) =>
          [item.username, item.nickname, item.ip].some((value) => value.toLowerCase().includes(keyword)),
        );
      }
      if (behavior) list = list.filter((item) => item.behavior === behavior);
      if (status) list = list.filter((item) => String(item.status) === status);
      const { rows, page, limit } = paginate(list, num(query, 'page', 1), num(query, 'limit', 10));
      return ok({ list: rows, total: list.length, page, limit });
    },
  },
  {
    method: 'GET',
    path: '/api/admin/monitor/logs/list',
    handler: ({ query }): ApiEnvelope<ListResult<OperationLogItem>> => {
      const keyword = str(query, 'keyword').toLowerCase();
      const status = str(query, 'status');
      const module = str(query, 'module');
      let list = demoState.operationLogs;
      if (keyword) {
        list = list.filter((item) =>
          [item.username, item.title, item.url].some((value) => value.toLowerCase().includes(keyword)),
        );
      }
      if (status) list = list.filter((item) => item.status === status);
      if (module) list = list.filter((item) => item.module === module);
      const { rows, page, limit } = paginate(list, num(query, 'page', 1), num(query, 'limit', 10));
      return ok({ list: rows, total: list.length, page, limit });
    },
  },
  {
    method: 'GET',
    path: '/api/admin/logs/detail',
    handler: ({ query }) => {
      const id = num(query, 'id', 0);
      const item = demoState.operationLogs.find((log) => log.id === id);
      return item ? ok(buildOperationDetail(item)) : fail('日志不存在', 404);
    },
  },

  // 系统配置
  { method: 'GET', path: '/api/admin/settings', handler: () => ok(demoState.config) },
  {
    method: 'POST',
    path: '/api/admin/settings/save',
    handler: ({ body }) => {
      const section = bodyStr(body, 'section');
      const values = body.values;
      const target = demoState.config[section as keyof SystemConfig];
      if (!target) return fail('配置区块不存在');
      if (values && typeof values === 'object') {
        Object.assign(target as unknown as Record<string, unknown>, values);
      }
      return ok(demoState.config);
    },
  },
  {
    method: 'POST',
    path: '/api/admin/settings/reset',
    handler: ({ body }) => {
      const section = bodyStr(body, 'section') as keyof SystemConfig;
      const defaults = buildConfig();
      if (!demoState.config[section]) return fail('配置区块不存在');
      Object.assign(
        demoState.config[section] as unknown as Record<string, unknown>,
        defaults[section] as unknown as Record<string, unknown>,
      );
      return ok(demoState.config);
    },
  },
  {
    method: 'POST',
    path: '/api/admin/settings/upload',
    handler: () => ok({ url: DEMO_IMAGE }),
  },

  // 个人中心
  { method: 'GET', path: '/api/admin/profile', handler: () => ok(demoState.profile) },
  {
    method: 'POST',
    path: '/api/admin/profile/contact',
    handler: ({ body }) => {
      const field = bodyStr(body, 'field');
      const value = bodyStr(body, 'value');
      if (field !== 'mobile' && field !== 'email') return fail('字段不支持');
      const profile: SelfProfile = demoState.profile;
      if (field === 'mobile') profile.mobile = value;
      else profile.email = value;
      const user = demoState.users.find((item) => item.id === profile.id);
      if (user) {
        if (field === 'mobile') user.mobile = value;
        else user.email = value;
      }
      return ok({ field, value });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/profile/password',
    handler: ({ body }) => (bodyStr(body, 'newPassword') ? ok(true) : fail('新密码不能为空')),
  },

  // 语言管理
  { method: 'GET', path: '/api/admin/languages/list', handler: () => ok(languageOverview()) },
  {
    method: 'GET',
    path: '/api/admin/languages/entries',
    handler: ({ query }): ApiEnvelope<LanguageEntryResult> => {
      const keyword = str(query, 'keyword').toLowerCase();
      const module = str(query, 'module');
      const type = str(query, 'type');
      let list = demoState.entries;
      if (keyword) {
        list = list.filter((entry) =>
          [entry.key, ...Object.values(entry.values)].some((value) =>
            value.toLowerCase().includes(keyword),
          ),
        );
      }
      if (module) list = list.filter((entry) => entry.module === module);
      if (type === 'system' || type === 'custom') list = list.filter((entry) => entry.type === type);
      const { rows, page, limit } = paginate(list, num(query, 'page', 1), num(query, 'limit', 10));
      return ok({ list: rows, total: list.length, page, limit });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/languages/save',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      const exist = demoState.languages.find((item) => item.id === id);
      if (exist) {
        exist.code = bodyStr(body, 'code') || exist.code;
        exist.name = bodyStr(body, 'name') || exist.name;
        exist.nativeName = bodyStr(body, 'nativeName') || exist.nativeName;
        exist.weigh = bodyNum(body, 'weigh') || exist.weigh;
        exist.status = bodyNum(body, 'status') || exist.status;
        return ok({ id });
      }
      const nextId = demoState.seq.language++;
      demoState.languages.push({
        id: nextId,
        code: bodyStr(body, 'code') || `l${nextId}`,
        name: bodyStr(body, 'name') || '新语言',
        nativeName: bodyStr(body, 'nativeName') || 'New',
        weigh: bodyNum(body, 'weigh'),
        status: bodyNum(body, 'status') || 1,
        translated: 0,
        isDefault: false,
      });
      return ok({ id: nextId });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/languages/del',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      if (!deleteById(demoState.languages, id)) return fail('语言不存在');
      return ok({ id });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/languages/entry',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      const values = (body.values ?? {}) as Record<string, string>;
      const exist = demoState.entries.find((item) => item.id === id);
      if (exist) {
        exist.values = { ...exist.values, ...values };
        exist.remark = bodyStr(body, 'remark') || exist.remark;
        return ok({ id });
      }
      const nextId = demoState.seq.entry++;
      demoState.entries.push({
        id: nextId,
        key: bodyStr(body, 'key') || `custom.key${nextId}`,
        module: 'custom',
        type: 'custom',
        remark: bodyStr(body, 'remark'),
        values,
      });
      return ok({ id: nextId });
    },
  },
  {
    method: 'POST',
    path: '/api/admin/languages/entry-del',
    handler: ({ body }) => {
      const id = bodyNum(body, 'id');
      if (!deleteById(demoState.entries, id)) return fail('词条不存在');
      return ok({ id });
    },
  },
];

// --- 计数维护 --------------------------------------------------------------

/** 角色成员数、部门人数是派生值：改完账号立刻重算，页面上不会出现「刚加的人没算进去」。 */
function refreshRoleCounts(): void {
  for (const role of demoState.roles) {
    role.memberCount = demoState.users.filter((user) =>
      user.roles.some((item) => item.id === role.id),
    ).length;
  }
}

function refreshDepartmentCounts(): void {
  for (const dept of demoState.departments) {
    dept.userCount = demoState.users.filter(
      (user) => user.departmentId === dept.id || user.departmentIds.includes(dept.id),
    ).length;
  }
}

// --- 匹配与导出 ------------------------------------------------------------

function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const patternParts = pattern.split('/');
  const pathParts = pathname.split('/');
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const expected = patternParts[index] ?? '';
    const actual = pathParts[index] ?? '';
    if (expected.startsWith(':')) params[expected.slice(1)] = decodeURIComponent(actual);
    else if (expected !== actual) return null;
  }
  return params;
}

export interface MockRequest {
  method?: string;
  body?: unknown;
  query?: Record<string, unknown>;
}

/**
 * 拦截点：`apiFetch` 在演示模式下不调 `$fetch`，改调这里。
 * 返回值仍是原始信封，业务码处理（409 续期、303 跳登录）留给请求器，两边行为一致。
 */
export async function mockEnvelope<T>(
  url: string,
  options: MockRequest = {},
): Promise<ApiEnvelope<T>> {
  const method = (options.method ?? 'GET').toUpperCase();
  const pathname = url.split('?')[0] ?? url;
  const query = options.query ?? {};

  // 只读闸门：除登录/退出/续期外，所有写操作直接拒绝（见 DEMO_WRITE_ALLOWED）。
  // 放在最前面，写处理器即便留着也不会被走到。
  if (method !== 'GET' && !DEMO_WRITE_ALLOWED.has(`${method} ${pathname}`)) {
    return { code: 403, msg: demoReadonlyMessage(), data: undefined as T };
  }
  // 上传接口的 body 是 FormData，不是普通对象；这里只取普通对象的键值。
  const rawBody = options.body;
  const body: Body =
    rawBody && typeof rawBody === 'object' && !(rawBody instanceof FormData)
      ? (rawBody as Body)
      : {};

  // 首次进入演示站时补一次派生计数，避免种子与后续 CRUD 的中间状态不一致。
  refreshRoleCounts();
  refreshDepartmentCounts();

  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchPath(route.path, pathname);
    if (!params) continue;
    return route.handler({ path: pathname, params, query, body }) as ApiEnvelope<T>;
  }

  return {
    code: 404,
    msg: `演示环境未实现该接口：${method} ${pathname}`,
    data: undefined as T,
  };
}

/** 演示站「最近一次活跃时间」，页脚可以拿它显示数据新鲜度（当前未使用，保留导出以便调试）。 */
export const demoBuildStamp = ago(0);
