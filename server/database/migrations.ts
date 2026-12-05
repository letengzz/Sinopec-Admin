/**
 * 数据库迁移：两段式。
 *
 * ① `migrateLegacyTableNames()` —— 在**建表语句之前**执行。
 *    表改名必须赶在 `CREATE TABLE IF NOT EXISTS role ...` 之前，否则会先建出一张
 *    空的新表，再改名就撞名了。这一步天然幂等（源表在、目标表不在才动手），
 *    所以不需要记账。
 *
 * ② `runMigrations()` —— 在种子之后执行，用 `schema_migration` 记账。
 *    处理「删字段」「搬节点」「补授权」这类不能重复做的改动。
 *
 * 两段都失败即抛：半迁移的库比启动不了更难查。
 *
 * 注意：**新鲜安装的库也会跑一遍 ②**（schema_migration 是空的）。所以每个迁移
 * 都必须写成「已经在目标状态就什么都不做」，不能假设自己是唯一一次机会。
 */
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { verifyPassword } from '../utils/auth/password';
import { richHtmlLooksDangerous, sanitizeRichHtml } from '../utils/rich-html';
import { encryptSecret, needsEncryption } from '../utils/security/secret-crypto';
import { LANGUAGE_ENTRY_SEEDS } from './language-seed';
import { SEED_ADMINS, SEED_USERS, defaultConfigRows } from './seed';

interface NameRow extends RowDataPacket {
  name: string;
}

interface CountRow extends RowDataPacket {
  total: number;
}

interface IdRow extends RowDataPacket {
  id: number;
}

interface RoleRuleRow extends RowDataPacket {
  id: number;
  rules: string | null;
}

export interface MigrationReport {
  applied: string[];
}

async function tableExists(pool: Pool, table: string): Promise<boolean> {
  const [rows] = await pool.query<CountRow[]>(
    `SELECT COUNT(*) AS total
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table],
  );
  return Number(rows[0]?.total ?? 0) > 0;
}

async function hasColumn(pool: Pool, table: string, column: string): Promise<boolean> {
  const [rows] = await pool.query<CountRow[]>(
    `SELECT COUNT(*) AS total
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column],
  );
  return Number(rows[0]?.total ?? 0) > 0;
}

async function hasIndex(pool: Pool, table: string, index: string): Promise<boolean> {
  const [rows] = await pool.query<CountRow[]>(
    `SELECT COUNT(*) AS total
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
    [table, index],
  );
  return Number(rows[0]?.total ?? 0) > 0;
}

/**
 * 旧表名 → 新表名。
 *
 * 顺序不是随手写的：`*_access` 要先于 `*_group` 改名 —— 两者的老名字里都带
 * `group`，先改短的会把长的那个留成孤儿。
 */
const TABLE_RENAMES: ReadonlyArray<readonly [string, string]> = [
  ['admin', 'user'],
  ['admin_group_access', 'user_role'],
  ['user_group_access', 'user_role'],
  ['admin_group', 'role'],
  ['user_group', 'role'],
  ['admin_rule', 'permission_rule'],
  ['admin_log', 'operation_log'],
];

/** 外键列也跟着功能改，避免 `user_role` 上挂着 `group_id`。 */
const COLUMN_RENAMES = [
  { table: 'user_role', from: 'uid', to: 'user_id' },
  { table: 'user_role', from: 'group_id', to: 'role_id' },
  { table: 'operation_log', from: 'admin_id', to: 'user_id' },
] as const;

const INDEX_RENAMES = [
  { table: 'user_role', from: 'uk_uid_group', to: 'uk_user_role' },
  { table: 'user_role', from: 'uk_user_group', to: 'uk_user_role' },
  { table: 'user_role', from: 'idx_group', to: 'idx_role' },
  { table: 'operation_log', from: 'idx_admin', to: 'idx_user' },
] as const;

/**
 * 表名对齐功能：管理员不再单独成模块，账号表就不该继续叫 `admin`；
 * 「角色组」这个概念统一叫「角色」，表名也跟着叫 `role`。
 *
 * 在 SCHEMA_STATEMENTS 之前调用。全新库没有旧表 → 什么都不做。
 */
export async function migrateLegacyTableNames(pool: Pool): Promise<string[]> {
  const renamed: string[] = [];

  for (const [from, to] of TABLE_RENAMES) {
    if (!(await tableExists(pool, from))) continue;
    if (await tableExists(pool, to)) continue; // 已经改过（或用户手工建了同名表）
    await pool.query(`RENAME TABLE \`${from}\` TO \`${to}\``);
    renamed.push(`${from} → ${to}`);
  }

  for (const { table, from, to } of COLUMN_RENAMES) {
    if (!(await tableExists(pool, table))) continue;
    if (!(await hasColumn(pool, table, from))) continue;
    if (await hasColumn(pool, table, to)) continue;
    await pool.query(
      `ALTER TABLE \`${table}\` CHANGE \`${from}\` \`${to}\` ${columnType(table, from)}`,
    );
    renamed.push(`${table}.${from} → ${table}.${to}`);
  }

  for (const { table, from, to } of INDEX_RENAMES) {
    if (!(await tableExists(pool, table))) continue;
    if (!(await hasIndex(pool, table, from))) continue;
    if (await hasIndex(pool, table, to)) continue;
    await pool.query(`ALTER TABLE \`${table}\` RENAME INDEX \`${from}\` TO \`${to}\``);
  }

  if (renamed.length > 0) {
    console.info(`[db] 表名已对齐功能：${renamed.join(', ')}`);
  }
  return renamed;
}

/** CHANGE 需要重复一遍列定义；这几列的定义很固定，直接查一次表结构最稳。 */
function columnType(table: string, column: string): string {
  const map: Record<string, string> = {
    'user_role.uid': "int unsigned NOT NULL COMMENT 'user.id'",
    'user_role.group_id': "int unsigned NOT NULL COMMENT 'role.id'",
    'operation_log.admin_id': 'int unsigned NOT NULL DEFAULT 0',
  };
  const type = map[`${table}.${column}`];
  if (!type) throw new Error(`缺少列定义：${table}.${column}`);
  return type;
}

function parseRuleIds(raw: string): number[] {
  return raw
    .split(',')
    .map((item) => Number.parseInt(item.trim(), 10))
    .filter((id) => Number.isFinite(id) && id > 0);
}

/** 一次性迁移里反复要用的「按名字找节点 id」。 */
async function ruleIdByName(pool: Pool, name: string): Promise<number> {
  const [rows] = await pool.query<IdRow[]>(
    'SELECT `id` FROM `permission_rule` WHERE `name` = ? LIMIT 1',
    [name],
  );
  return rows[0]?.id ?? 0;
}

/**
 * 保证一组按钮节点存在（挂在 `parentName` 下），返回 name → id。
 * 已存在的节点不重建，id 沿用库里的 —— 授权串里引用的就是这些 id。
 */
async function ensureRuleNodes(
  pool: Pool,
  parentName: string,
  nodes: ReadonlyArray<{ name: string; title: string }>,
): Promise<Map<string, number>> {
  const parentId = await ruleIdByName(pool, parentName);
  const result = new Map<string, number>();
  if (!parentId) return result;

  const ts = Math.floor(Date.now() / 1000);
  for (const node of nodes) {
    const existing = await ruleIdByName(pool, node.name);
    if (existing) {
      result.set(node.name, existing);
      continue;
    }
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?, 'button', ?, ?, '', '', 0, 1, ?, ?)",
      [parentId, node.title, node.name, ts, ts],
    );
    if (inserted.insertId) result.set(node.name, inserted.insertId);
  }
  return result;
}

/**
 * 把一批节点补进「已经拥有 `anchorName` 的角色」。
 *
 * 用「是否拥有锚点节点」而不是「是否叫管理员」来挑角色：角色名可以改，
 * 权限集合才是事实。超级管理员（`'*'`）不用补，它天生拥有全部节点。
 */
async function grantRulesToRolesWith(
  pool: Pool,
  anchorName: string,
  ids: readonly number[],
): Promise<void> {
  if (ids.length === 0) return;
  const anchorId = await ruleIdByName(pool, anchorName);
  if (!anchorId) return;

  const [roles] = await pool.query<RoleRuleRow[]>('SELECT `id`,`rules` FROM `role`');
  for (const role of roles) {
    const raw = (role.rules ?? '').trim();
    if (!raw || raw === '*') continue; // 超管用 '*'，不需要补
    const current = parseRuleIds(raw);
    if (!current.includes(anchorId)) continue; // 本来就没这个能力，别借着迁移提权
    const missing = ids.filter((id) => !current.includes(id));
    if (missing.length === 0) continue;
    await pool.query('UPDATE `role` SET `rules` = ?, `update_time` = ? WHERE `id` = ?', [
      [...current, ...missing].join(','),
      Math.floor(Date.now() / 1000),
      role.id,
    ]);
  }
}

/** 1) 删掉「账号类型」字段。一个人和后台的关系只由「他有哪些角色」表达。 */
async function dropUserType(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user'))) return;
  if (await hasIndex(pool, 'user', 'idx_type')) {
    await pool.query('ALTER TABLE `user` DROP KEY `idx_type`');
  }
  if (await hasColumn(pool, 'user', 'user_type')) {
    await pool.query('ALTER TABLE `user` DROP COLUMN `user_type`');
  }
}

/** 2) 账号表加 `department_id`，并把演示账号落到各自的部门。 */
async function addUserDepartment(pool: Pool): Promise<void> {
  if (!(await hasColumn(pool, 'user', 'department_id'))) {
    await pool.query(
      "ALTER TABLE `user` ADD COLUMN `department_id` int unsigned NOT NULL DEFAULT 0 COMMENT '所属部门 department.id，0 = 未分配' AFTER `username`",
    );
  }
  if (!(await hasIndex(pool, 'user', 'idx_department'))) {
    await pool.query('ALTER TABLE `user` ADD KEY `idx_department` (`department_id`)');
  }

  // 只在 department 表真的有对应 id 时才写：用户可能已经把默认部门删了。
  const fallback = new Map<string, number>();
  for (const admin of SEED_ADMINS) fallback.set(admin.username, admin.departmentId);
  for (const user of SEED_USERS) fallback.set(user.username, user.departmentId);

  for (const [username, departmentId] of fallback) {
    const [dept] = await pool.query<CountRow[]>(
      'SELECT COUNT(*) AS total FROM `department` WHERE `id` = ?',
      [departmentId],
    );
    if (Number(dept[0]?.total ?? 0) === 0) continue;
    await pool.query(
      'UPDATE `user` SET `department_id` = ? WHERE `username` = ? AND `department_id` = 0',
      [departmentId, username],
    );
  }
}

/**
 * 3) 「角色组」统一叫「角色」；普通用户也是角色。
 *
 * 前端的入口也从「权限管理」改成「角色管理」，路由跟着改成 /admin/system/roles ——
 * 页面讲的是什么，路径就该叫什么，否则收藏夹里永远躺着一个会误导人的 URL。
 */
async function renameRoles(pool: Pool): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);

  // 页面讲的是「角色」，管理里的目录也就该叫「角色管理」。名字只改一次，
  // 之后再改由用户自己决定（所以这里按旧名匹配，不是无条件覆盖）。
  await pool.query("UPDATE `role` SET `name` = '超级管理员' WHERE `name` = '超级管理组'");
  await pool.query("UPDATE `role` SET `name` = '普通用户' WHERE `name` = '只读访客'");

  // 普通用户 = 最小权限：仪表盘 + 个人中心。之前「只读访客」能看到大半个后台，
  // 那更像「只读管理员」，和「普通用户」不是一回事。
  const dashboard = await ruleIdByName(pool, 'dashboard');
  const profile = await ruleIdByName(pool, 'system/profile');
  const profileIndex = await ruleIdByName(pool, 'system/profile/index');
  const profileEdit = await ruleIdByName(pool, 'system/profile/edit');
  const minimal = [dashboard, profile, profileIndex, profileEdit].filter((id) => id > 0);
  await pool.query(
    "UPDATE `role` SET `rules` = ?, `update_time` = ? WHERE `name` = '普通用户' AND `rules` NOT LIKE '%*%'",
    [minimal.join(','), ts],
  );

  await pool.query(
    "UPDATE `permission_rule` SET `title` = 'layout.menu.roles', `icon` = 'role', `path` = '/admin/system/roles', `update_time` = ? WHERE `name` = 'system/role'",
    [ts],
  );
}

/** 4) 部门管理：补菜单节点 + 给「能管人」的角色补授权。 */
async function addDepartmentMenu(pool: Pool): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);
  const systemDir = await ruleIdByName(pool, 'system');
  if (!systemDir) return;

  const menuId = await ruleIdByName(pool, 'system/department');
  let targetId = menuId;
  if (!targetId) {
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?, 'menu', 'layout.menu.departments', 'system/department', '/admin/system/departments', 'department', 50, 1, ?, ?)",
      [systemDir, ts, ts],
    );
    targetId = inserted.insertId;
  }
  if (!targetId) return;

  const actions = await ensureRuleNodes(pool, 'system/department', [
    { name: 'system/department/index', title: 'auth.action.view' },
    { name: 'system/department/add', title: 'auth.action.add' },
    { name: 'system/department/edit', title: 'auth.action.edit' },
    { name: 'system/department/del', title: 'auth.action.delete' },
  ]);

  // 以「能看用户列表」为锚点：能管人的角色，自然也该能维护部门树。
  await grantRulesToRolesWith(pool, 'system/user/index', [targetId, ...actions.values()]);
}

/**
 * 职位管理：补菜单节点 + 给「能管项目 / 能管账号」的角色补授权。
 *
 * 用两个锚点而不是一个：项目管理员（有 system/department/index）和人事
 * （有 system/user/index）都该维护职位，锚在单个节点上会漏掉另一批人。
 * 表结构由 SCHEMA_STATEMENTS 在迁移之前建好（CREATE TABLE IF NOT EXISTS），
 * 这里只补权限节点 —— 节点是数据，不是结构，种子只在空库时填。
 */
async function addPositionMenu(pool: Pool): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);
  const systemDir = await ruleIdByName(pool, 'system');
  if (!systemDir) return;

  let targetId = await ruleIdByName(pool, 'system/position');
  if (!targetId) {
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?, 'menu', 'layout.menu.positions', 'system/position', '/admin/system/positions', 'position', 45, 1, ?, ?)",
      [systemDir, ts, ts],
    );
    targetId = inserted.insertId;
  }
  if (!targetId) return;

  const actions = await ensureRuleNodes(pool, 'system/position', [
    { name: 'system/position/index', title: 'auth.action.view' },
    { name: 'system/position/add', title: 'auth.action.add' },
    { name: 'system/position/edit', title: 'auth.action.edit' },
    { name: 'system/position/del', title: 'auth.action.delete' },
  ]);
  const granted = [targetId, ...actions.values()];
  await grantRulesToRolesWith(pool, 'system/department/index', granted);
  await grantRulesToRolesWith(pool, 'system/user/index', granted);
}

/**
 * 5) 操作日志改成「所有账号的日志」。
 *
 * 之前非超管只能看自己的日志，日志页对普通管理员形同虚设。现在日志是团队
 * 级的审计视图：能进日志页就能看全部，接口不再按登录人裁剪。相应地，
 * 「能看用户列表」的角色补上日志节点，否则这个改动对他们没有意义。
 */
async function openOperationLog(pool: Pool): Promise<void> {
  const logMenu = await ruleIdByName(pool, 'system/log');
  if (!logMenu) return;
  const actions = await ensureRuleNodes(pool, 'system/log', [
    { name: 'system/log/index', title: 'auth.action.view' },
  ]);
  await grantRulesToRolesWith(pool, 'system/user/index', [logMenu, ...actions.values()]);
}

/** 6) 没有角色的账号补「普通用户」：删了类型字段之后，没人能靠字段登录了。 */
async function assignDefaultRole(pool: Pool): Promise<void> {
  const [role] = await pool.query<IdRow[]>(
    "SELECT `id` FROM `role` WHERE `name` = '普通用户' ORDER BY `id` ASC LIMIT 1",
  );
  const roleId = role[0]?.id;
  if (!roleId) return;

  await pool.query(
    'INSERT IGNORE INTO `user_role` (`user_id`,`role_id`) SELECT u.`id`, ? FROM `user` u LEFT JOIN `user_role` ur ON ur.`user_id` = u.`id` WHERE ur.`user_id` IS NULL',
    [roleId],
  );
}

/** 7) 让「部门管理」在菜单里排在「用户管理」之后（老库里新节点默认 weigh=0 会掉到底部）。 */
async function tidyMenuWeights(pool: Pool): Promise<void> {
  const weights: ReadonlyArray<readonly [string, number]> = [
    ['system/user', 60],
    ['system/department', 50],
    ['system/role', 40],
    ['system/rule', 30],
    ['system/log', 20],
    ['system/settings', 10],
  ];
  for (const [name, weigh] of weights) {
    await pool.query('UPDATE `permission_rule` SET `weigh` = ? WHERE `name` = ? AND `weigh` <> ?', [
      weigh,
      name,
      weigh,
    ]);
  }
}

interface ColumnTypeRow extends RowDataPacket {
  COLUMN_TYPE: string;
}

/**
 * 富文本正文扩容：公告内容改为富文本 HTML 后可能超过 text 的 64KB。
 * 按 information_schema 的实际类型判断，只有仍是 text 时才 ALTER；
 * mediumtext/longtext 一律跳过，重复执行不会反复改表。
 */
async function widenNoticeContent(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'announcement'))) return;
  const [rows] = await pool.query<ColumnTypeRow[]>(
    `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'announcement' AND COLUMN_NAME = 'content'
       LIMIT 1`,
  );
  const type = rows[0]?.COLUMN_TYPE ?? '';
  if (type === 'mediumtext' || type === 'longtext') return;
  await pool.query(
    "ALTER TABLE `announcement` MODIFY COLUMN `content` mediumtext COMMENT '正文内容（富文本 HTML）'",
  );
}

interface Migration {
  name: string;
  run: (pool: Pool) => Promise<void>;
}

/** 8) 角色加 `code`（编码）：名字可以随便改，代码里引用的标识不该跟着改名。 */
async function addRoleCode(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'role'))) return;
  if (!(await hasColumn(pool, 'role', 'code'))) {
    await pool.query(
      "ALTER TABLE `role` ADD COLUMN `code` varchar(50) NOT NULL DEFAULT '' COMMENT '角色编码：代码/接口里引用的稳定标识' AFTER `name`",
    );
  }

  // 三个种子角色按名字补编码（幂等：只在 code 还是空的时候写）。
  // 名字是弱匹配 —— 已被改过名的角色跳过即可，编码本来就该人工维护。
  const known: ReadonlyArray<readonly [string, string]> = [
    ['超级管理员', 'super'],
    ['管理员', 'admin'],
    ['普通用户', 'member'],
  ];
  for (const [name, code] of known) {
    await pool.query("UPDATE `role` SET `code` = ? WHERE `name` = ? AND `code` = ''", [code, name]);
  }
}

/**
 * 8) 语言管理菜单：把 system/language 及四个按钮补进已有安装。
 *
 * 全新库由 SEED_RULES 写入，这里按 name 查得到就跳过，所以两边不会打架。
 * 授权锚点仍用「能看用户列表」，与部门/日志菜单保持一致。
 */
async function addLanguageMenu(pool: Pool): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);
  const systemDir = await ruleIdByName(pool, 'system');
  if (!systemDir) return;

  let menuId = await ruleIdByName(pool, 'system/language');
  if (!menuId) {
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?, 'menu', 'layout.menu.languages', 'system/language', '/admin/system/languages', 'language', 15, 1, ?, ?)",
      [systemDir, ts, ts],
    );
    menuId = inserted.insertId;
  }
  if (!menuId) return;

  const actions = await ensureRuleNodes(pool, 'system/language', [
    { name: 'system/language/index', title: 'auth.action.view' },
    { name: 'system/language/add', title: 'auth.action.add' },
    { name: 'system/language/edit', title: 'auth.action.edit' },
    { name: 'system/language/del', title: 'auth.action.delete' },
  ]);
  await grantRulesToRolesWith(pool, 'system/user/index', [menuId, ...actions.values()]);
}

interface EntryIdRow extends RowDataPacket {
  id: number;
  key: string;
}

/**
 * 9.5) 词条分「系统 / 自定义」两类。
 *
 * 系统词条 = 从项目内置 zh/en.json 导入的那批（key 在 LANGUAGE_ENTRY_SEEDS 里）。
 * 它们是页面文案的兜底：允许改译文，但不允许删 —— 删掉之后界面会自动回退到
 * 内置文案，列表里那条记录就成了「删了却还在用」的幽灵。
 * 其余（后台手填的 key）一律 custom，可以随便删。
 *
 * 顺带把种子表里的新 key 补进来（INSERT IGNORE，管理员改过的译文不会被覆盖）。
 * 类型以种子表为唯一事实来源：先全部归一成 custom，再按 key 标 system，
 * 所以这个迁移重复执行也不会漂。
 */
async function addLanguageEntryType(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'language_entry'))) return;
  if (!(await hasColumn(pool, 'language_entry', 'type'))) {
    await pool.query(
      "ALTER TABLE `language_entry` ADD COLUMN `type` varchar(16) NOT NULL DEFAULT 'custom' COMMENT 'system = 内置语言文件导入 / custom = 后台新增' AFTER `module`",
    );
  }
  if (!(await hasIndex(pool, 'language_entry', 'idx_type'))) {
    await pool.query('ALTER TABLE `language_entry` ADD KEY `idx_type` (`type`)');
  }

  await importLanguageEntries(pool);
  await markSeedEntriesAsSystem(pool);
}

/**
 * 按种子表校正词条类型：先全部归一成 custom，再把种子里的 key 标 system。
 * 种子表是「哪些 key 属于系统」的唯一事实来源，所以这里可以重复执行。
 */
async function markSeedEntriesAsSystem(pool: Pool): Promise<void> {
  await pool.query("UPDATE `language_entry` SET `type` = 'custom' WHERE `type` <> 'custom'");
  const keys = LANGUAGE_ENTRY_SEEDS.map((seed) => seed.key);
  for (let i = 0; i < keys.length; i += 500) {
    await pool.query("UPDATE `language_entry` SET `type` = 'system' WHERE `key` IN (?)", [
      keys.slice(i, i + 500),
    ]);
  }
}

/**
 * 9.6) 界面文案增补后，把新 key 补成系统词条。
 *
 * 上一批导入已经记账、不会重跑，而 `pnpm lang:sync` 生成的种子表会随 zh/en.json
 * 增长 —— 没有这一步，语言管理里会永远缺最近新增的那些文案。
 * INSERT IGNORE：只补缺失的 key，管理员改过的译文一条都不动。
 */
async function syncLanguageSeedEntries(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'language_entry'))) return;
  await importLanguageEntries(pool);
  await markSeedEntriesAsSystem(pool);
}

/**
 * 工资分页从「列表翻页」改成「导出分段」：新 key 交给 seed 补齐，
 * 已存在的 key 按旧值匹配刷新成新口径（列表不分页、规则只作用于导出）。
 */
async function refreshSalaryExportPagingEntries(pool: Pool): Promise<void> {
  await importLanguageEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    ['layout.salary.settings.pagingTitle', 'zh', '分页与小计', '导出分页与小计'],
    [
      'layout.salary.settings.pagingTitle',
      'en',
      'Paging and subtotal',
      'Export paging and subtotal',
    ],
    ['layout.salary.settings.pageSize', 'zh', '每页条数', '导出每页条数'],
    ['layout.salary.settings.pageSize', 'en', 'Rows per page', 'Export rows per page'],
    [
      'layout.salary.settings.pageSizeHint',
      'zh',
      '手工输入每页显示多少条（1 ~ 500）。填 -1 表示不分页：当前筛选结果一次全部显示，页脚只保留总条数。',
      '只作用于导出的工资表，列表始终一次显示全部。按此条数分段：填 -1 表示导出不分段，整张表连续。',
    ],
    [
      'layout.salary.settings.pageSizeHint',
      'en',
      'Enter how many rows each page shows (1–500). Enter -1 for no pagination: every filtered row appears at once and the footer only shows the total.',
      'Applies to the exported workbook only; the list always shows every row. Enter -1 to export as one continuous sheet without breaks.',
    ],
    ['layout.salary.settings.summary', 'zh', '每页小计', '导出每页小计'],
    ['layout.salary.settings.summary', 'en', 'Subtotal each page', 'Subtotal each exported page'],
    [
      'layout.salary.settings.summaryPickHint',
      'zh',
      '勾选要参与小计的列，只统计当前页的数据。',
      '勾选要参与小计的列；导出时每段末尾会加一行小计，只统计这一段的数据。',
    ],
    [
      'layout.salary.settings.summaryPickHint',
      'en',
      'Pick the numeric columns to total; only the current page is summed.',
      'Pick the numeric columns to total; a subtotal row is appended after each segment, summing only that segment.',
    ],
    [
      'layout.salary.settings.summaryNone',
      'zh',
      '还没有选择小计列，合计行只会显示「小计 / 本页条数」。',
      '不勾小计则导出时按每页条数插入打印分页符；勾选后可选要统计的列。',
    ],
    [
      'layout.salary.settings.summaryNone',
      'en',
      'No columns picked yet; the subtotal row shows only the label and row count.',
      'Without subtotals, a print page break is inserted after each segment; pick columns to total them instead.',
    ],
  ]);
}

/**
 * 模板对应关系改成「= 开头才算公式，否则按文本填」：
 * 说明与占位提示按旧值刷新一遍，免得旧文案继续告诉管理员不写等号也是公式。
 */
async function refreshSalaryTemplateTextEntries(pool: Pool): Promise<void> {  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    [
      'layout.salary.settings.mappingFormulaHint',
      'zh',
      '下拉右侧可直接写 Excel 公式（先把下拉设为「不填写」）：花括号里的列字母或字段名代表本行的这一格，行号会自动补上；还支持 if 条件判断，else 可省略。',
      '下拉右侧可直接写内容（先把下拉设为「不填写」）：以 = 开头的按 Excel 公式写入，花括号里的列字母或字段名代表本行的这一格，行号会自动补上，还支持 if 条件判断（else 可省略）；不以 = 开头的按文本写入，每个人那一行都填这段文字，只想填前几行就照示例把行数写在花括号里。',
    ],
    [
      'layout.salary.settings.mappingFormulaHint',
      'en',
      'You can also type an Excel formula on the right (set the dropdown to Leave blank first): a column letter or field name in braces refers to this cell on the current row, and the row number is filled in automatically. An if condition is supported too, and else is optional.',
      'Type the content on the right (set the dropdown to Leave blank first): text starting with = is written as an Excel formula, where a column letter or field name in braces refers to this cell on the current row and the row number is filled in automatically; if conditions are supported and else is optional. Anything else is written as plain text on every row — to fill only the first few rows, put the row count in braces as in the example.',
    ],
    ['layout.salary.settings.mappingFormulaPlaceholder', 'zh', 'Excel 公式', 'Excel 公式或文本'],
    ['layout.salary.settings.mappingFormulaPlaceholder', 'en', 'Excel formula', 'Excel formula or text'],
  ]);
}

/**
 * 公式里引用没配列的字段改成「按人代入数值」后，速查表底部那句提醒要补上这层意思：
 * 否则管理员还是会以为必须给「扣除工资」单独占一列才能写公式。
 */
async function refreshSalaryFormulaValueEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    [
      'layout.salary.settings.formulaHelpNote',
      'zh',
      '公式列和文本列都不会再自动追加减「扣除工资」，需要在公式里自己写。公式必须带 =，否则会被当成文字填进格子。',
      '公式列和文本列都不会再自动追加减「扣除工资」，需要在公式里自己写。公式里引用的字段即使没在对应关系里占一列，也会按当前这个人的数值直接代入，不用为了写公式多配一列；公式必须带 =，否则会被当成文字填进格子。',
    ],
    [
      'layout.salary.settings.formulaHelpNote',
      'en',
      'Formula and text columns never get an automatic “− deduction”; write it into the formula yourself. A formula must start with =, otherwise it is written as plain text.',
      'Formula and text columns never get an automatic “− deduction”; write it into the formula yourself. A field referenced in a formula is filled with that person’s value even when it is not mapped to a column. A formula must start with =, otherwise it is written as plain text.',
    ],
  ]);
}

/**
 * if 改成「导出时判好、只写成立的那一边」后，速查表里那条说明不能再写「条件成立才减」，
 * 得说清楚 Excel 里已经看不到 IF 了。
 */
async function refreshSalaryFormulaIfEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    [
      'layout.salary.settings.formulaHelpIfMeaning',
      'zh',
      '公式里按条件扣款：条件成立才减，else 可省略（不写就按 0）。',
      '公式里按条件扣款：导出时按每个人的数据判好，只写成立的那一边（没扣款就整段不写），Excel 里看不到 IF；else 可省略（不写就按 0）。',
    ],
    [
      'layout.salary.settings.formulaHelpIfMeaning',
      'en',
      'Deduct conditionally inside a formula: only subtracts when the condition holds; else can be omitted (defaults to 0).',
      'Deduct conditionally inside a formula: the condition is resolved during export, so only the matching side is written (nothing at all when there is no deduction) and no IF appears in Excel; else can be omitted (defaults to 0).',
    ],
  ]);
}

/**
 * 模板公式说明从「只支持 {列字母}」扩成「字段名 + if 判断」：
 * 词条是新增的（INSERT IGNORE 已补），这里再把已入库的旧说明按 key 直接覆盖。
 *
 * 这两个 key 刚上线、不会有管理员改过的版本，所以不像别处那样按旧值匹配。
 */
async function refreshSalaryTemplateFormulaEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  const ts = Math.floor(Date.now() / 1000);
  const values: Record<string, { zh: string; en: string }> = {
    'layout.salary.settings.mappingFormulaHint': {
      zh: '下拉右侧可直接写 Excel 公式（先把下拉设为「不填写」）：花括号里的列字母或字段名代表本行的这一格，行号会自动补上；还支持 if 条件判断，else 可省略。',
      en: 'You can also type an Excel formula on the right (set the dropdown to Leave blank first): a column letter or field name in braces refers to this cell on the current row, and the row number is filled in automatically. An if condition is supported too, and else is optional.',
    },
    'layout.salary.settings.mappingFormulaPlaceholder': {
      zh: 'Excel 公式',
      en: 'Excel formula',
    },
  };

  for (const [key, text] of Object.entries(values)) {
    for (const lang of ['zh', 'en'] as const) {
      await pool.query(
        `UPDATE \`language_value\` lv
            INNER JOIN \`language_entry\` le ON le.\`id\` = lv.\`entry_id\`
            SET lv.\`value\` = ?, lv.\`update_time\` = ?
          WHERE le.\`key\` = ? AND lv.\`lang_code\` = ?`,
        [text[lang], ts, key, lang],
      );
    }
  }
}

/**
 * 离职扣除只保留「扣金额」：同步新词条、按旧值刷新带「扣差价」口径的文案，
 * 并把扣差价与离职日期相关的词条从语言管理里清掉 —— 留着只会让人以为还能用。
 */
async function syncAttendanceAmountOnlyEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    ['layout.attendance.hours.deducted', 'zh', '{kind} {hours} 小时', '扣除 {hours} 小时'],
    ['layout.attendance.hours.deducted', 'en', '{kind} {hours} h', 'Deducted {hours} h'],
    [
      'layout.attendance.hours.deductedSummary',
      'zh',
      '本月扣除 {total} 小时（扣金额 {amount} / 扣差价 {difference}）',
      '本月扣除 {total} 小时',
    ],
    [
      'layout.attendance.hours.deductedSummary',
      'en',
      'Deducted {total} h this month (amount {amount} / difference {difference})',
      'Deducted {total} h this month',
    ],
    [
      'layout.attendance.deduct.deductedHours',
      'zh',
      '共 {total} 小时（扣金额 {amount} / 扣差价 {difference}）',
      '共 {total} 小时',
    ],
    [
      'layout.attendance.deduct.deductedHours',
      'en',
      '{total} h in total (amount {amount} / difference {difference})',
      '{total} h in total',
    ],
    [
      'layout.attendance.deduct.empty',
      'zh',
      '当前勾选项算不出要扣的工时：检查扣除金额、日工资，或到设置里勾选扣除项目。',
      '算不出要扣的工时：检查扣除金额和日工资，或到设置里勾选「离职人员扣除金额」。',
    ],
    [
      'layout.attendance.deduct.empty',
      'en',
      'Nothing to deduct with the current options: check the amount, the daily wage, or enable a deduction in Settings.',
      'Nothing to deduct: check the amount and the daily wage, or enable 「Deduct an amount from resigned staff」 in Settings.',
    ],
    [
      'layout.attendance.deduct.disabled',
      'zh',
      '先在设置里勾选「离职人员扣除金额」或「扣除差价」',
      '先在设置里勾选「离职人员扣除金额」',
    ],
    [
      'layout.attendance.deduct.disabled',
      'en',
      'Enable 「Deduct an amount…」 or 「Deduct the wage difference…」 in Settings first',
      'Enable 「Deduct an amount from resigned staff」 in Settings first',
    ],
  ]);

  await dropLanguageEntries(pool, [
    'layout.attendance.hours.deduct-difference',
    'layout.attendance.rules.deductDifference',
    'layout.attendance.rules.deductDifferenceHint',
    'layout.attendance.deduct.resignDate',
    'layout.attendance.deduct.resignDatePlaceholder',
    'layout.attendance.deduct.resignDateRequired',
    'layout.attendance.deduct.actualWage',
    'layout.attendance.deduct.attendanceHours',
    'layout.attendance.deduct.attendanceDays',
    'layout.attendance.deduct.differenceHours',
  ]);
}

/**
 * 工资表去掉「账号」列后，搜索框提示里的「/ 账号」也要跟着去掉。
 *
 * 只改了文案值，key 没变，`importLanguageEntries` 的 INSERT IGNORE 覆盖不到老行，
 * 所以按旧值刷新；管理员在语言管理里改过的译文不受影响。
 */
async function syncSalarySearchEntry(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    ['layout.salary.searchPlaceholder', 'zh', '搜索姓名 / 账号', '搜索姓名'],
    ['layout.salary.searchPlaceholder', 'en', 'Search name or account', 'Search name'],
  ]);
}

/**
 * 工资发放按项目隔离。
 *
 * `salary_payout` 原来一个月一行（全公司一起标记），现在一个项目一行：
 *   1. 加 `department_id`，主键改成 (month, department_id)；
 *   2. 旧记录是「全公司都发了」的语义，按现有顶级项目各复制一份再删掉原行 ——
 *      升级后原来标过的月份在每个项目里仍是已发，不会突然集体变回未发放。
 */
async function salaryPayoutPerDepartment(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'salary_payout'))) return;

  if (!(await hasColumn(pool, 'salary_payout', 'department_id'))) {
    await pool.query(
      "ALTER TABLE `salary_payout` ADD COLUMN `department_id` int unsigned NOT NULL DEFAULT 0 COMMENT '发放所属项目 department.id（顶级部门）' AFTER `month`",
    );
  }

  // 主键必须带上项目：否则两个项目同一个月的记录会互相顶掉。
  const [keys] = await pool.query<Array<{ Column_name: string } & RowDataPacket>>(
    "SHOW KEYS FROM `salary_payout` WHERE `Key_name` = 'PRIMARY'",
  );
  if (!keys.some((key) => String(key.Column_name) === 'department_id')) {
    await pool.query(
      'ALTER TABLE `salary_payout` DROP PRIMARY KEY, ADD PRIMARY KEY (`month`,`department_id`)',
    );
  }

  const [legacy] = await pool.query<
    Array<{
      month: string;
      paid_time: number;
      operator_id: number;
      operator_name: string;
      update_time: number;
    } & RowDataPacket>
  >(
    'SELECT `month`,`paid_time`,`operator_id`,`operator_name`,`update_time` FROM `salary_payout` WHERE `department_id` = 0',
  );
  if (legacy.length === 0) return;

  const [projects] = await pool.query<Array<{ id: number } & RowDataPacket>>(
    'SELECT `id` FROM `department` WHERE `pid` = 0',
  );
  if (projects.length > 0) {
    const rows = legacy.flatMap((row) =>
      projects.map((project) => [
        String(row.month),
        Number(project.id),
        Number(row.paid_time),
        Number(row.operator_id),
        String(row.operator_name),
        Number(row.update_time),
      ]),
    );
    await pool.query<ResultSetHeader>(
      'INSERT IGNORE INTO `salary_payout` (`month`,`department_id`,`paid_time`,`operator_id`,`operator_name`,`update_time`) VALUES ?',
      [rows],
    );
  }
  // 0 = 「没有项目」的占位行：扩散完就删掉，否则会留下一条谁都取消不掉的「已发放」。
  await pool.query('DELETE FROM `salary_payout` WHERE `department_id` = 0');
}

/**
 * 自定义分隔符示例里的 `||` 会被 Vue I18n 当成复数分隔符解析，页面直接报
 * "Plural must have messages"。改成文字描述，绕开消息语法里的保留字符。
 *
 * 上一条词条迁移可能已经把旧值写进库，所以除了重新同步种子（INSERT IGNORE），
 * 还要按旧值 overrides 一次；管理员手工改过的值不会被冲掉。
 */
async function fixToolboxPlaceholderEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    [
      'layout.contentCompare.customPlaceholder',
      'zh',
      '输入分隔符，如 ; 或 ||',
      '输入分隔符，如 ; 或两个竖线',
    ],
    [
      'layout.contentCompare.customPlaceholder',
      'en',
      'Enter a delimiter, e.g. ; or ||',
      'Enter a delimiter, e.g. ; or two vertical bars',
    ],
  ]);
}

/**
 * 「项目管理」改名「部门管理」，并把顶级部门的规则从「永远启用、不能删」
 * 改成「和普通部门一样」。
 *
 * 两步走：新词条（如 rootDeleteWarn）由 `syncLanguageSeedEntries` 用 INSERT IGNORE 补；
 * 已有的 key 只是**值**变了，`importLanguageEntries` 不会覆盖，必须按旧值刷新 ——
 * 这样管理员在语言管理里手工改过的译文不会被冲掉。
 *
 * 另外把「顶级不能停用 / 不能删除」这两条废弃词条删掉：代码已不再引用它们，
 * 留着只会在语言管理里暗示一条已经不成立的规则。种子表里也没有它们，不会复活。
 */
async function syncDepartmentRenameEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    ['layout.menu.departments', 'zh', '项目管理', '部门管理'],
    ['layout.menu.departments', 'en', 'Projects', 'Departments'],
    ['monitor.module.department', 'zh', '项目管理', '部门管理'],
    ['monitor.module.department', 'en', 'Projects', 'Departments'],
    ['auth.dept.title', 'zh', '项目管理', '部门管理'],
    ['auth.dept.title', 'en', 'Projects', 'Departments'],
    ['auth.dept.add', 'zh', '新增项目', '新增部门'],
    ['auth.dept.add', 'en', 'New project', 'New department'],
    ['auth.dept.edit', 'zh', '编辑项目', '编辑部门'],
    ['auth.dept.edit', 'en', 'Edit project', 'Edit department'],
    ['auth.dept.detailTitle', 'zh', '项目详情', '部门详情'],
    ['auth.dept.detailTitle', 'en', 'Project details', 'Department details'],
    ['auth.dept.name', 'zh', '项目名称', '部门名称'],
    ['auth.dept.parent', 'zh', '上级项目', '上级部门'],
    ['auth.dept.parent', 'en', 'Parent project', 'Parent department'],
    ['auth.dept.root', 'zh', '顶级项目', '顶级部门'],
    [
      'auth.dept.statusHint',
      'zh',
      '停用后不能给新账号选这个项目，已有成员不受影响',
      '停用后不能给新账号选这个部门，已有成员不受影响',
    ],
    [
      'auth.dept.statusHint',
      'en',
      'Disabled projects cannot be picked for new accounts; existing members are unaffected',
      'Disabled departments cannot be picked for new accounts; existing members are unaffected',
    ],
    ['auth.dept.empty', 'zh', '还没有项目', '还没有部门'],
    ['auth.dept.empty', 'en', 'No projects yet', 'No departments yet'],
    [
      'auth.dept.deleteHint',
      'zh',
      '顶级项目，以及有子项目或成员的项目不能删除',
      '有子部门或成员的部门不能删除，空部门（含顶级）可以删',
    ],
    [
      'auth.dept.deleteHint',
      'en',
      'Top-level projects and those with sub-projects or members cannot be deleted',
      'Departments with sub-departments or members cannot be deleted; empty ones (including top level) can',
    ],
    ['auth.dept.keyword', 'zh', '搜索项目名称', '搜索部门名称'],
    ['auth.dept.keyword', 'en', 'Search project', 'Search departments'],
    ['auth.dept.addChild', 'zh', '新增子项目', '新增子部门'],
    ['auth.dept.addChild', 'en', 'Add sub-project', 'Add sub-department'],
  ]);

  await pool.query(
    `DELETE lv FROM \`language_value\` lv
        INNER JOIN \`language_entry\` le ON le.\`id\` = lv.\`entry_id\`
      WHERE le.\`key\` IN ('auth.dept.rootStatusLocked','auth.dept.rootDeleteLocked')`,
  );
  await pool.query(
    "DELETE FROM `language_entry` WHERE `key` IN ('auth.dept.rootStatusLocked','auth.dept.rootDeleteLocked')",
  );
}

/**
 * 人员顺序改成「按月各存一份」：补上月份下拉的新词条，
 * 并把 orderHint 补一句「每个月的顺序分开保存」。
 *
 * 用 applyLanguageOverrides 按旧值刷新，管理员在语言管理里改过的文案不会被冲掉。
 */
async function syncAttendanceOrderMonthEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await applyLanguageOverrides(pool, [
    [
      'layout.attendance.exportDialog.orderHint',
      'zh',
      '表里从上往下就是这个顺序。可以直接拖动行，也可以点右侧箭头逐行微调。',
      '表里从上往下就是这个顺序。可以直接拖动行，也可以点右侧箭头逐行微调；每个月的顺序分开保存。',
    ],
    [
      'layout.attendance.exportDialog.orderHint',
      'en',
      'Rows export in this top-to-bottom order. Drag a row, or use the arrows to nudge it.',
      'Rows export in this top-to-bottom order. Drag a row, or use the arrows to nudge it. Each month keeps its own order.',
    ],
  ]);
}

/**
 * 考勤项目下拉改为取「项目管理」的顶级项目后，演示用的项目名不再需要：
 * 补上新词条，同时清掉这三个已经入库的演示项目名。
 */
async function syncAttendanceProjectSource(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await dropLanguageEntries(pool, [
    'layout.attendance.projects.refinery',
    'layout.attendance.projects.ethylene',
    'layout.attendance.projects.logistics',
  ]);
}

/**
 * 考勤判定口径调整：「缺中间打卡」不再只指缺两段 —— 缺上午下班、缺下午上班、
 * 两段都缺，只要勾选就都算一天，工时也按整天补足。
 *
 * 两条词条的说法变了，INSERT IGNORE 不会覆盖已存在的行，这里按旧值刷一次。
 */
async function syncAttendanceMiddleRuleEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await applyLanguageOverrides(pool, [
    [
      'layout.attendance.rules.missingMiddle',
      'zh',
      '缺「上午下班 + 下午上班」也算一天',
      '缺「上午下班」或「下午上班」也算一天',
    ],
    [
      'layout.attendance.rules.missingMiddle',
      'en',
      'Missing morning-out + afternoon-in still counts as a full day',
      'Missing morning-out or afternoon-in still counts as a full day',
    ],
    [
      'layout.attendance.rules.missingMiddleHint',
      'zh',
      '不勾选时，只有上午上班和下午下班两次打卡按半天计算。',
      '只要求上午上班、下午下班都有打卡：缺上午下班、缺下午上班、两段都缺都按一天计算，工时按整天补足。不勾选时按半天计算。',
    ],
    [
      'layout.attendance.rules.missingMiddleHint',
      'en',
      'Unchecked: only morning-in and afternoon-out counts as a half day.',
      'Only morning-in and afternoon-out are required: missing morning-out, afternoon-in, or both still counts as a full day with full-day hours. Unchecked: half day.',
    ],
  ]);
}

/**
 * 账号新增「身份证号」：钉钉考勤报表里只有姓名 + 身份证号能稳定定位到人，
 * 昵称可能重名，所以匹配必须靠这两个字段。
 */
async function addUserIdCard(pool: Pool): Promise<void> {
  if (!(await hasColumn(pool, 'user', 'id_card'))) {
    await pool.query(
      "ALTER TABLE `user` ADD COLUMN `id_card` varchar(18) NOT NULL DEFAULT '' COMMENT '身份证号：钉钉考勤导入按「姓名 + 身份证号」匹配账号' AFTER `mobile`",
    );
  }
  if (!(await hasIndex(pool, 'user', 'idx_id_card'))) {
    await pool.query('ALTER TABLE `user` ADD KEY `idx_id_card` (`id_card`)');
  }
}

/** 账号新增「职位」：人员管理表单与导入模板共用这一列，默认空串不影响老数据。 */
async function addUserPosition(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user'))) return;
  if (!(await hasColumn(pool, 'user', 'position'))) {
    await pool.query(
      "ALTER TABLE `user` ADD COLUMN `position` varchar(50) NOT NULL DEFAULT '' COMMENT '职位' AFTER `nickname`",
    );
  }
}

/**
 * 人员管理新增银行信息：开户行名称、工资银行账号、银行行号。
 * 三列都是选填，默认空串，老数据不受影响。
 */
async function addUserBankFields(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user'))) return;
  const columns: Array<[string, string]> = [
    ['bank_name', "ADD COLUMN `bank_name` varchar(100) NOT NULL DEFAULT '' COMMENT '开户行名称' AFTER `position`"],
    ['bank_account', "ADD COLUMN `bank_account` varchar(50) NOT NULL DEFAULT '' COMMENT '工资银行账号' AFTER `bank_name`"],
    ['bank_code', "ADD COLUMN `bank_code` varchar(20) NOT NULL DEFAULT '' COMMENT '银行行号' AFTER `bank_account`"],
  ];
  for (const [name, definition] of columns) {
    if (!(await hasColumn(pool, 'user', name))) {
      await pool.query("ALTER TABLE `user` " + definition);
    }
  }
}

/**
 * 人员管理新增工资字段：考勤工资、实际工资。
 *
 * 两列都可为空，用 NULL 表示「没填过」而不是 0 —— 导出时才能如实留空，
 * 不会把「还没定薪」的人写成 0 元。
 */
async function addUserSalaryFields(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user'))) return;
  const columns: Array<[string, string]> = [
    [
      'attendance_salary',
      "ADD COLUMN `attendance_salary` decimal(12,2) DEFAULT NULL COMMENT '考勤工资（元），NULL = 未填写' AFTER `position`",
    ],
    [
      'actual_salary',
      "ADD COLUMN `actual_salary` decimal(12,2) DEFAULT NULL COMMENT '实际工资（元），NULL = 未填写' AFTER `attendance_salary`",
    ],
  ];
  for (const [name, definition] of columns) {
    if (!(await hasColumn(pool, 'user', name))) {
      await pool.query('ALTER TABLE `user` ' + definition);
    }
  }
}

/**
 * 离职扣除：账号表加「离职日期」与「离职扣除金额」两列。
 *
 * 日工资（考勤工资 / 实际工资）是**日**薪，罚款得先折成工时才能从考勤里扣，
 * 所以这里只存「谁什么时候离职」「扣多少钱」，折算与分摊都在前端按当前设置实时算 ——
 * 设置一改（标准工时变了），扣出来的工时跟着变，不用回写数据库。
 */
async function addUserDeductionFields(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user'))) return;
  const columns: Array<[string, string]> = [
    [
      'resign_date',
      "ADD COLUMN `resign_date` char(10) NOT NULL DEFAULT '' COMMENT '离职日期 YYYY-MM-DD，空 = 在职' AFTER `actual_salary`",
    ],
    [
      'deduction_amount',
      "ADD COLUMN `deduction_amount` decimal(12,2) DEFAULT NULL COMMENT '离职扣除金额（元），NULL = 不扣' AFTER `resign_date`",
    ],
  ];
  for (const [name, definition] of columns) {
    if (!(await hasColumn(pool, 'user', name))) {
      await pool.query('ALTER TABLE `user` ' + definition);
    }
  }
}

/**
 * 工资设置新增「扣除工资」：元/月固定金额，从考勤最终工资里扣。
 *
 * 和离职扣除金额（deduction_amount）分开存：那笔是离职时一次性按日薪折成工时、
 * 从考勤里扣；这笔是每月都会扣的固定项，跟日薪、出勤都无关。
 */
async function addUserDeductionSalary(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user'))) return;
  if (!(await hasColumn(pool, 'user', 'deduction_salary'))) {
    await pool.query(
      "ALTER TABLE `user` ADD COLUMN `deduction_salary` decimal(12,2) DEFAULT NULL COMMENT '扣除工资（元/月，固定），NULL = 不扣' AFTER `actual_salary`",
    );
  }
}

/**
 * 差价口径改成「(考勤工资 − 实际工资) × 考勤天数」后，两条说法过期了：
 * 设置里的勾选说明、弹窗预览里那句「应扣 X 小时」。
 *
 * 新词条（考勤工时 / 考勤天数）由 INSERT IGNORE 补进来，已有 key 用 applyLanguageOverrides
 * 按旧值刷 —— 管理员在语言管理里改过的文案不会被冲掉。
 */
async function syncDeductionDifferenceRule(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await applyLanguageOverrides(pool, [
    [
      'layout.attendance.rules.deductDifferenceHint',
      'zh',
      '勾选后，按「实际工资 − 考勤工资」的日差价自动折成工时扣除，口径与扣金额一致；实际工资不高于考勤工资时不扣。',
      '勾选后自动算差价：日差价 = 考勤工资 − 实际工资，差价金额 = 日差价 × 考勤天数（考勤工时 ÷ 标准日工时），再按「金额 ÷ 考勤工资 × 标准日工时」折成工时扣除，口径与扣金额一致。实际工资不低于考勤工资时不扣。',
    ],
    [
      'layout.attendance.rules.deductDifferenceHint',
      'en',
      'When checked, the daily difference between actual wage and attendance wage is converted to hours the same way. No deduction when the actual wage is not higher.',
      'When checked the difference is calculated automatically: daily difference = attendance wage − actual wage, total difference = daily difference × attendance days (attendance hours ÷ standard daily hours), then converted to hours by amount ÷ attendance wage × standard daily hours — same rule as the amount deduction. No deduction when the actual wage is not lower than the attendance wage.',
    ],
    [
      'layout.attendance.deduct.differenceHours',
      'zh',
      '应扣 {hours} 小时（日差价 {diff} 元）',
      '应扣 {hours} 小时（日差价 {diff} 元 × {days} 天 = {amount} 元）',
    ],
    [
      'layout.attendance.deduct.differenceHours',
      'en',
      '{hours} h to deduct (daily difference {diff} CNY)',
      '{hours} h to deduct (daily difference {diff} CNY × {days} days = {amount} CNY)',
    ],
  ]);
}

/**
 * 项目归属只留一处真相：`user.department_id` 迁进 `user_department`，再删掉这一列。
 *
 * 背景：账号可以属多个项目，映射表 `user_department` 是完整关系；`user.department_id`
 * 只是「主项目」的副本。副本和关系表各写各的，就会出事 —— Excel 批量导入只写了列，
 * 没写映射表，页面按映射表读，于是「石家庄炼化导出来只有 5 个人」。
 *
 * 迁移顺序不能换：
 *   1. 给映射表加 `is_primary`；
 *   2. 把列里的值补进映射表（已有同名的行由 IGNORE 跳过）；
 *   3. 按列里的值标主项目，列里没有的（department_id = 0）取最小 department_id 兜底；
 *   4. 确认每个账号最多一个主项目后再删列 —— 删列是不可逆的，宁可停在这一步报错。
 */
async function migrateUserDepartments(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user_department'))) return;

  if (!(await hasColumn(pool, 'user_department', 'is_primary'))) {
    await pool.query(
      "ALTER TABLE `user_department` ADD COLUMN `is_primary` tinyint(1) NOT NULL DEFAULT 0 COMMENT '1 = 主项目（登录归属、数据范围的根）' AFTER `department_id`",
    );
  }
  if (!(await hasIndex(pool, 'user_department', 'idx_primary'))) {
    await pool.query('ALTER TABLE `user_department` ADD KEY `idx_primary` (`user_id`,`is_primary`)');
  }

  if (!(await hasColumn(pool, 'user', 'department_id'))) return;

  // 2. 列里的归属补进映射表
  await pool.query(
    'INSERT IGNORE INTO `user_department` (`user_id`,`department_id`,`is_primary`) ' +
      'SELECT `id`,`department_id`,1 FROM `user` WHERE `department_id` > 0',
  );

  // 3. 主项目 = 列里那个部门；列是 0（未分配）的账号取最小 department_id，保证范围根有值
  await pool.query(
    'UPDATE `user_department` ud JOIN `user` u ON u.`id` = ud.`user_id` ' +
      'SET ud.`is_primary` = (ud.`department_id` = u.`department_id`) ' +
      'WHERE u.`department_id` > 0',
  );
  await pool.query(
    'UPDATE `user_department` ud ' +
      'JOIN (SELECT `user_id`, MIN(`department_id`) AS `min_id` FROM `user_department` GROUP BY `user_id`) t ' +
      'ON t.`user_id` = ud.`user_id` AND t.`min_id` = ud.`department_id` ' +
      'SET ud.`is_primary` = 1 ' +
      'WHERE NOT EXISTS (SELECT 1 FROM (SELECT `user_id` FROM `user_department` WHERE `is_primary` = 1) p ' +
      'WHERE p.`user_id` = ud.`user_id`)',
  );

  // 4. 兜底校验：一个账号出现两个主项目就是回填逻辑出错，别急着删列
  const [dupes] = await pool.query<CountRow[]>(
    'SELECT COUNT(*) AS total FROM (SELECT `user_id` FROM `user_department` ' +
      'WHERE `is_primary` = 1 GROUP BY `user_id` HAVING COUNT(*) > 1) t',
  );
  if (Number(dupes[0]?.total ?? 0) > 0) {
    throw new Error('项目归属迁移中止：有账号被标了多个主项目，请先人工核对 user_department');
  }

  await pool.query('ALTER TABLE `user` DROP COLUMN `department_id`');
}

/**
 * 把「分配角色 / 分配项目」从「编辑」里拆成独立权限节点。
 *
 * 之前两者的显隐与接口都挂在 `system/user/edit` 下：给了编辑就等于给了分配角色
 * 和调整项目归属，粒度太粗。拆成独立节点后，升级必须保持行为不变 —— 已经拥有
 * 「编辑」的角色自动补上这两个节点，否则那些管理员升级后会突然看不到这两个入口。
 * 之后想单独授予（比如「只能调项目、不能改资料」）再在角色管理里拆开勾。
 */
async function addUserAssignRuleNodes(pool: Pool): Promise<void> {
  const nodes = await ensureRuleNodes(pool, 'system/user', [
    { name: 'system/user/assignRole', title: 'auth.action.assignRole' },
    { name: 'system/user/assignDept', title: 'auth.action.assignDept' },
  ]);
  await grantRulesToRolesWith(pool, 'system/user/edit', [...nodes.values()]);
}

/**
 * 涉密列加宽到 255。
 *
 * `enc:v1:` + base64(iv 12B + tag 16B + 密文) 会占掉明文的 2 倍左右：
 * 50 位账号加密后约 110 字符，varchar(50) 装不下。加宽是无损的，
 * 重复执行也不改变任何数据，所以不需要额外判断当前宽度。
 */
async function widenUserSecretColumns(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user'))) return;
  const columns: Array<[string, string]> = [
    ['bank_name', "MODIFY COLUMN `bank_name` varchar(255) NOT NULL DEFAULT '' COMMENT '开户行名称（AES-256-GCM 密文）'"],
    ['bank_account', "MODIFY COLUMN `bank_account` varchar(255) NOT NULL DEFAULT '' COMMENT '工资银行账号（AES-256-GCM 密文）'"],
    ['bank_code', "MODIFY COLUMN `bank_code` varchar(255) NOT NULL DEFAULT '' COMMENT '银行行号（AES-256-GCM 密文）'"],
    ['id_card', "MODIFY COLUMN `id_card` varchar(255) NOT NULL DEFAULT '' COMMENT '身份证号（AES-256-GCM 密文）'"],
  ];
  for (const [name, definition] of columns) {
    if (!(await hasColumn(pool, 'user', name))) continue;
    await pool.query("ALTER TABLE `user` " + definition);
  }
}

/**
 * 把已有的明文涉密资料就地加密。
 *
 * 走 JS 而不是 SQL：AES-256-GCM 的认证标签 MySQL 的 AES_ENCRYPT 给不了，
 * 而且密钥必须留在应用侧 —— 一旦让数据库能解密，DBA 账号就又成了突破口。
 *
 * 只处理「非空且没有 enc: 前缀」的值，因此可以反复执行：
 * 中途失败、重启重跑都只会接着加密剩下的明文。
 */
async function encryptUserSecrets(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user'))) return;

  interface SecretRow extends RowDataPacket {
    id: number;
    bank_name: string;
    bank_account: string;
    bank_code: string;
    id_card: string;
  }

  const [rows] = await pool.query<SecretRow[]>(
    "SELECT `id`,`bank_name`,`bank_account`,`bank_code`,`id_card` FROM `user` " +
      "WHERE `bank_name` <> '' OR `bank_account` <> '' OR `bank_code` <> '' OR `id_card` <> ''",
  );

  const fields: Array<[keyof SecretRow, string]> = [
    ['bank_name', 'user.bank_name'],
    ['bank_account', 'user.bank_account'],
    ['bank_code', 'user.bank_code'],
    ['id_card', 'user.id_card'],
  ];

  let changed = 0;
  for (const row of rows) {
    const assignments: string[] = [];
    const params: unknown[] = [];
    for (const [column, field] of fields) {
      const value = row[column];
      if (!needsEncryption(value)) continue;
      assignments.push(`\`${column}\` = ?`);
      params.push(encryptSecret(value, field));
    }
    if (assignments.length === 0) continue;
    await pool.query(`UPDATE \`user\` SET ${assignments.join(', ')} WHERE \`id\` = ?`, [
      ...params,
      row.id,
    ]);
    changed += 1;
  }

  if (changed > 0) {
    console.info(`[security] 已将 ${changed} 个账号的涉密资料转为密文存储`);
  }
}

/** 考勤打卡表：按人按天存原始打卡时刻，状态由前端按当前设置实时判定。 */
async function addAttendanceDay(pool: Pool): Promise<void> {
  if (await tableExists(pool, 'attendance_day')) return;
  await pool.query(
    `CREATE TABLE \`attendance_day\` (
      \`id\` int unsigned NOT NULL AUTO_INCREMENT,
      \`user_id\` int unsigned NOT NULL COMMENT 'user.id',
      \`work_date\` char(10) NOT NULL COMMENT '考勤日期 YYYY-MM-DD',
      \`punches\` varchar(255) NOT NULL DEFAULT '' COMMENT '当天打卡时刻 HH:mm，逗号分隔，按时间升序',
      \`source\` varchar(20) NOT NULL DEFAULT 'dingtalk' COMMENT '数据来源：dingtalk / manual',
      \`update_time\` bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`uk_user_date\` (\`user_id\`,\`work_date\`),
      KEY \`idx_date\` (\`work_date\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='考勤打卡（按人按天）'`,
  );
}

/**
 * 考勤支持「手动改时长」：两列存人工填的值，NULL 表示仍按打卡自动计算。
 *
 * 为什么不另建表：手动值和打卡记录是「一天一条」的一对一关系，同一行存下来
 * 重导时随整月 DELETE 一起清掉，天然满足「重新导入就回到报表计算结果」。
 */
async function addAttendanceManualHours(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'attendance_day'))) return;
  if (!(await hasColumn(pool, 'attendance_day', 'manual_hours'))) {
    await pool.query(
      "ALTER TABLE `attendance_day` ADD COLUMN `manual_hours` decimal(4,1) DEFAULT NULL COMMENT '手动考勤时长（小时），NULL = 按打卡自动算' AFTER `source`",
    );
  }
  if (!(await hasColumn(pool, 'attendance_day', 'manual_overtime'))) {
    await pool.query(
      "ALTER TABLE `attendance_day` ADD COLUMN `manual_overtime` decimal(4,1) DEFAULT NULL COMMENT '手动加班时长（小时），NULL = 按打卡自动算' AFTER `manual_hours`",
    );
  }
}

/**
 * 9) 把项目内置语言文件的全部词条导入数据库。
 *
 * 数据是 `scripts/sync-language-seed.mjs` 从 zh/en.json 生成的 TS 常量：
 * 生产构建的 .output 里不一定还有 i18n 目录，运行时读文件不可靠。
 * 全用 INSERT IGNORE —— 管理员改过的译文不会被种子覆盖，只补齐缺失的 key。
 */
async function importLanguageEntries(pool: Pool): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);

  // 语言定义由 seedIfEmpty 写入，这里再兜一次（老库可能没有这两行）。
  await pool.query(
    "INSERT IGNORE INTO `language` (`code`,`name`,`native_name`,`weigh`,`status`,`create_time`,`update_time`) VALUES ('zh','简体中文','简体中文',100,1,?,?),('en','English','English',90,1,?,?)",
    [ts, ts, ts, ts],
  );

  // `type` 是后加的列（见 addLanguageEntryType）。这个函数在若干迁移里被复用，
  // 执行顺序不保证列已经存在，所以按实际表结构拼 SQL 而不是假设它有。
  const hasType = await hasColumn(pool, 'language_entry', 'type');
  const entryRows = LANGUAGE_ENTRY_SEEDS.map((seed) =>
    hasType ? [seed.key, seed.module, 'system', ts, ts] : [seed.key, seed.module, ts, ts],
  );
  const columns = hasType
    ? '(`key`,`module`,`type`,`create_time`,`update_time`)'
    : '(`key`,`module`,`create_time`,`update_time`)';
  for (let i = 0; i < entryRows.length; i += 200) {
    await pool.query(`INSERT IGNORE INTO \`language_entry\` ${columns} VALUES ?`, [
      entryRows.slice(i, i + 200),
    ]);
  }

  const [entries] = await pool.query<EntryIdRow[]>('SELECT `id`,`key` FROM `language_entry`');
  const idByKey = new Map(entries.map((row) => [row.key, Number(row.id)]));
  const valueRows: unknown[][] = [];
  for (const seed of LANGUAGE_ENTRY_SEEDS) {
    const entryId = idByKey.get(seed.key);
    if (!entryId) continue;
    for (const [code, value] of Object.entries(seed as unknown as Record<string, unknown>)) {
      if (code === 'key' || code === 'module') continue;
      valueRows.push([entryId, code, String(value ?? ''), ts]);
    }
  }
  for (let i = 0; i < valueRows.length; i += 200) {
    await pool.query(
      'INSERT IGNORE INTO `language_value` (`entry_id`,`lang_code`,`value`,`update_time`) VALUES ?',
      [valueRows.slice(i, i + 200)],
    );
  }
}

/**
 * 按「旧值匹配」刷新译文：只覆盖还留着旧种子文案的行。
 *
 * 为什么 WHERE 里要带原值：管理员在语言管理里改过的内容绝不能被迁移冲掉，
 * 所以只有「当前值恰好等于旧种子文案」的行才更新，其余一律放过。
 */
type LanguageOverride = readonly [
  key: string,
  langCode: string,
  oldValue: string,
  newValue: string,
];

async function applyLanguageOverrides(
  pool: Pool,
  overrides: readonly LanguageOverride[],
): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);
  for (const [key, lang, oldValue, newValue] of overrides) {
    await pool.query(
      `UPDATE \`language_value\` lv
          INNER JOIN \`language_entry\` le ON le.\`id\` = lv.\`entry_id\`
          SET lv.\`value\` = ?, lv.\`update_time\` = ?
        WHERE le.\`key\` = ? AND lv.\`lang_code\` = ? AND lv.\`value\` = ?`,
      [newValue, ts, key, lang, oldValue],
    );
  }
}

/**
 * 10) 部门数据范围上线后，几条「部门不参与权限」的旧提示要换成新口径。
 *
 * 词条本身由 importLanguageEntries 用 INSERT IGNORE 补齐（新 key）。
 * 已经存在的 key 交给 applyLanguageOverrides 按旧值匹配刷新。
 */
async function refreshScopeLanguageEntries(pool: Pool): Promise<void> {
  await importLanguageEntries(pool);

  await applyLanguageOverrides(pool, [
    [
      'auth.user.departmentHint',
      'zh',
      '部门只用于归档与筛选，不参与权限判定',
      '部门决定可见的数据范围：本部门及下级部门',
    ],
    [
      'auth.user.departmentHint',
      'en',
      'Departments are for grouping and filtering only, not for permissions',
      'Departments define visible data: your department and its sub-departments',
    ],
    [
      'auth.user.assignDepartmentHint',
      'zh',
      '部门只用于归档与筛选，不参与权限判定',
      '只能把账号分配到本部门及下级部门',
    ],
    [
      'auth.user.assignDepartmentHint',
      'en',
      'Departments are for grouping only, not for permissions',
      'You can only assign accounts to your department or its sub-departments',
    ],
  ]);
}

/**
 * 11) 「语言代码」的提示换了口径。
 *
 * 旧文案让用户去改 nuxt.config.ts，而现在新增语言完全不需要动配置 ——
 * 这句提示现在直接挂在字段标签的圆形问号上，点开就是它，留着旧说法
 * 等于在界面上教错方法。
 */
async function refreshLanguageCodeHint(pool: Pool): Promise<void> {
  await applyLanguageOverrides(pool, [
    [
      'auth.language.codeHint',
      'zh',
      '需与 nuxt.config.ts 的 i18n.locales.code 一致；新增语言还要在那里注册才能在界面切换',
      '小写字母开头，如 ja、ko；新增后无需改代码，右上角语言切换器立即出现，停用即消失',
    ],
    [
      'auth.language.codeHint',
      'en',
      'Must match nuxt.config.ts i18n.locales.code; register it there to enable switching',
      'Lowercase letters first, e.g. ja, ko. No code change needed: the header switcher picks it up immediately and drops it when disabled.',
    ],
  ]);
}

/**
 * 12) 顶栏品牌并入 `app.title`。
 *
 * 侧栏标题、顶栏品牌、浏览器标签页、水印现在都读同一个词条 —— 品牌名只该有
 * 一个来源，否则「语言管理」里能改的只是其中一处，改完看着没生效。
 * `layout.header.brand` 因此没有消费方了，留着的话在语言管理里就多一条
 * 「改了没反应」的词条，干脆连值一起删掉。
 */
async function dropHeaderBrandEntry(pool: Pool): Promise<void> {
  await pool.query(
    `DELETE lv FROM \`language_value\` lv
        INNER JOIN \`language_entry\` le ON le.\`id\` = lv.\`entry_id\`
      WHERE le.\`key\` = ?`,
    ['layout.header.brand'],
  );
  await pool.query('DELETE FROM `language_entry` WHERE `key` = ?', ['layout.header.brand']);
}

/** 删掉一整组词条（值 + 词条行）：页面改版后不再使用的标签不该留在语言管理里。 */
async function dropLanguageEntries(pool: Pool, keys: readonly string[]): Promise<void> {
  for (const key of keys) {
    await pool.query(
      `DELETE lv FROM \`language_value\` lv
          INNER JOIN \`language_entry\` le ON le.\`id\` = lv.\`entry_id\`
        WHERE le.\`key\` = ?`,
      [key],
    );
    await pool.query('DELETE FROM `language_entry` WHERE `key` = ?', [key]);
  }
}

/**
 * 操作日志详情改版：行内展开 → 右侧抽屉 + 报文按钮组。
 *
 * 三件事：
 *   ① 新文案（报文内容 / 复制 / 已复制 / 复制失败）入库；
 *   ② 两条改了说法的旧文案按旧值刷成新值（INSERT IGNORE 不会覆盖已存在的行列）；
 *   ③ 抽屉里不再有「响应消息 / 请求信息」两个分区标题，对应词条删掉，
 *      免得语言管理页留着一堆页面上根本找不到的键。
 */
async function syncOperationLogDrawerEntries(pool: Pool): Promise<void> {
  await importLanguageEntries(pool);

  await applyLanguageOverrides(pool, [
    ['monitor.logs.expandHint', 'zh', '点击操作时间可展开日志详情', '点击操作时间可在右侧查看详情'],
    [
      'monitor.logs.expandHint',
      'en',
      'Click the operation time to expand details',
      'Click the operation time to view details on the right',
    ],
    [
      'monitor.online.kickConfirm',
      'zh',
      '确定强制该会话下线吗？该用户的所有令牌将立即失效。',
      '确定强制该会话下线吗？该用户的所有令牌将立即失效，并会被跳转到登录页。',
    ],
    [
      'monitor.online.kickConfirm',
      'en',
      'Force this session offline? All of its tokens will be revoked immediately.',
      'Force this session offline? All of its tokens will be revoked immediately and the user will be sent back to the sign-in page.',
    ],
  ]);

  await dropLanguageEntries(pool, ['monitor.logs.response', 'monitor.logs.request']);
}

/**
 * 操作日志抽屉再次调整：报文从四块共用一个按钮组拆成「请求信息 / 响应信息」两块。
 *
 * 旧库里这两个键可能还留着上一版的「响应消息」文案，而「报文内容」已经没人用了。
 * 先删掉再按种子重新导入，保证 db 里的译文和 i18n 文件一致。
 */
async function syncSplitPayloadSectionEntries(pool: Pool): Promise<void> {
  await dropLanguageEntries(pool, [
    'monitor.logs.request',
    'monitor.logs.response',
    'monitor.logs.payload',
  ]);
  await syncLanguageSeedEntries(pool);
}

/**
 * 系统配置页：五个区块的新词条入库；「基础设置」菜单改名「系统配置」。
 * INSERT IGNORE 不覆盖老值，所以菜单标题要用 applyLanguageOverrides 按旧值刷一次。
 */
async function syncSystemConfigEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await applyLanguageOverrides(pool, [
    ['layout.menu.systemSettings', 'zh', '基础设置', '系统配置'],
    ['layout.menu.systemSettings', 'en', 'Settings', 'System Config'],
  ]);
}

/** 系统配置新增维护模式 / 开放注册：新词条入库。 */
async function syncAccessConfigEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
}

/**
 * 系统名称的真相改到「系统配置 → 网站配置」，语言管理里的 app.title 退场。
 *
 * 先同步再删：种子里已经没有这个 key，但老库可能还留着系统词条；
 * 顺序反过来的话，这次同步会把它重新插回来。
 */
async function dropAppTitleEntry(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await dropLanguageEntries(pool, ['app.title']);
}

/**
 * 网站配置改成点击预览图上传后，「请输入图片地址 / 预览」这些旧文案没人用了。
 * 同上：先同步新种子，再删旧键，最后按旧值刷新 logoHint 的说法。
 */
async function cleanupSiteImageLanguageEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await dropLanguageEntries(pool, [
    'layout.systemConfig.site.logoPlaceholder',
    'layout.systemConfig.site.faviconPlaceholder',
    'layout.systemConfig.site.preview',
  ]);
  await applyLanguageOverrides(pool, [
    [
      'layout.systemConfig.site.logoHint',
      'zh',
      '填写图片 URL，预览区会实时显示',
      '侧栏、顶栏与授权页展示的站点主标识',
    ],
    [
      'layout.systemConfig.site.logoHint',
      'en',
      'Enter an image URL; the preview updates immediately',
      'Main mark shown in the sidebar, header and sign-in pages',
    ],
  ]);
}

/**
 * 系统监控 ①：结构。
 *
 * 全新库由 schema.ts 建表时就已经带上全部新列，这里用 hasColumn / hasIndex
 * 逐个补齐「已经跑过的旧库」；DDL 用 CREATE TABLE IF NOT EXISTS 所以新库重跑也无副作用。
 */
async function addMonitorSchema(pool: Pool): Promise<void> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS \`login_log\` (
      \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
      \`user_id\` int unsigned NOT NULL DEFAULT 0,
      \`username\` varchar(50) NOT NULL DEFAULT '',
      \`nickname\` varchar(50) NOT NULL DEFAULT '',
      \`behavior\` varchar(20) NOT NULL DEFAULT 'login',
      \`status\` tinyint(1) NOT NULL DEFAULT 1,
      \`message\` varchar(255) NOT NULL DEFAULT '',
      \`ip\` varchar(50) NOT NULL DEFAULT '',
      \`ip_location\` varchar(120) NOT NULL DEFAULT '',
      \`browser\` varchar(60) NOT NULL DEFAULT '',
      \`os\` varchar(60) NOT NULL DEFAULT '',
      \`useragent\` varchar(255) NOT NULL DEFAULT '',
      \`create_time\` bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (\`id\`),
      KEY \`idx_user\` (\`user_id\`),
      KEY \`idx_time\` (\`create_time\`),
      KEY \`idx_behavior\` (\`behavior\`),
      KEY \`idx_status\` (\`status\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='登录日志表'`,
  );

  const operationColumns: ReadonlyArray<readonly [string, string]> = [
    ['module', "varchar(50) NOT NULL DEFAULT ''"],
    ['trace_id', "varchar(40) NOT NULL DEFAULT ''"],
    ['status', "varchar(16) NOT NULL DEFAULT 'success'"],
    ['duration', 'int unsigned NOT NULL DEFAULT 0'],
    ['error_msg', "varchar(255) NOT NULL DEFAULT ''"],
    ['request_headers', 'text'],
    ['response_headers', 'text'],
    ['response_body', 'text'],
    ['ip_location', "varchar(120) NOT NULL DEFAULT ''"],
    ['browser', "varchar(60) NOT NULL DEFAULT ''"],
    ['os', "varchar(60) NOT NULL DEFAULT ''"],
  ];
  for (const [name, definition] of operationColumns) {
    if (await hasColumn(pool, 'operation_log', name)) continue;
    await pool.query(`ALTER TABLE \`operation_log\` ADD COLUMN \`${name}\` ${definition}`);
  }
  const operationIndexes: ReadonlyArray<readonly [string, string]> = [
    ['idx_trace', 'trace_id'],
    ['idx_status', 'status'],
    ['idx_module', 'module'],
  ];
  for (const [name, column] of operationIndexes) {
    if (await hasIndex(pool, 'operation_log', name)) continue;
    await pool.query(`ALTER TABLE \`operation_log\` ADD KEY \`${name}\` (\`${column}\`)`);
  }

  const tokenColumns: ReadonlyArray<readonly [string, string]> = [
    ['session_id', "varchar(40) NOT NULL DEFAULT ''"],
    ['last_active_time', 'bigint NOT NULL DEFAULT 0'],
    ['last_refresh_time', 'bigint NOT NULL DEFAULT 0'],
    ['ip', "varchar(50) NOT NULL DEFAULT ''"],
    ['ip_location', "varchar(120) NOT NULL DEFAULT ''"],
    ['browser', "varchar(60) NOT NULL DEFAULT ''"],
    ['os', "varchar(60) NOT NULL DEFAULT ''"],
    ['useragent', "varchar(255) NOT NULL DEFAULT ''"],
  ];
  for (const [name, definition] of tokenColumns) {
    if (await hasColumn(pool, 'token', name)) continue;
    await pool.query(`ALTER TABLE \`token\` ADD COLUMN \`${name}\` ${definition}`);
  }
  const tokenIndexes: ReadonlyArray<readonly [string, string]> = [
    ['idx_session', 'session_id'],
    ['idx_active', 'last_active_time'],
  ];
  for (const [name, column] of tokenIndexes) {
    if (await hasIndex(pool, 'token', name)) continue;
    await pool.query(`ALTER TABLE \`token\` ADD KEY \`${name}\` (\`${column}\`)`);
  }

  // 旧会话没有 session_id：先按摘要给每行一个稳定值，再把 refresh 行对齐到
  // 同用户、同登录时刻的 access 行 —— 否则续期/强退会配不上对。
  await pool.query("UPDATE `token` SET `session_id` = LEFT(`token`, 32) WHERE `session_id` = ''");
  await pool.query(
    `UPDATE \`token\` r
        JOIN \`token\` a
          ON a.\`user_id\` = r.\`user_id\`
         AND a.\`create_time\` = r.\`create_time\`
         AND a.\`type\` = 'admin'
         SET r.\`session_id\` = a.\`session_id\`
       WHERE r.\`type\` = 'admin_refresh' AND r.\`session_id\` <> a.\`session_id\``,
  );
  await pool.query(
    'UPDATE `token` SET `last_active_time` = `create_time` WHERE `last_active_time` = 0',
  );
}

/**
 * 系统监控 ②：菜单。
 *
 * 「系统日志」不新建第二个日志菜单 —— 把原来的 system/log 节点（id 35）搬到新目录下，
 * 改名、改路径，权限标识保持不变，这样已有角色授权和接口验权都不用动。
 */
async function addSystemMonitorMenu(pool: Pool): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);

  let dirId = await ruleIdByName(pool, 'monitor');
  if (!dirId) {
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (0, 'menu_dir', 'layout.menu.monitor', 'monitor', '#group-monitor', 'monitor', 65, 1, ?, ?)",
      [ts, ts],
    );
    dirId = inserted.insertId;
  }
  if (!dirId) return;

  let onlineId = await ruleIdByName(pool, 'monitor/online');
  if (!onlineId) {
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?, 'menu', 'layout.menu.onlineUsers', 'monitor/online', '/admin/monitor/online', 'monitor', 60, 1, ?, ?)",
      [dirId, ts, ts],
    );
    onlineId = inserted.insertId;
  }

  // 只搬「还停在旧路径」的节点：管理员在菜单管理里改过的标题不会被迁移覆盖。
  await pool.query(
    "UPDATE `permission_rule` SET `pid` = ?, `path` = '/admin/monitor/logs', `title` = 'layout.menu.systemLogs', `icon` = 'file', `weigh` = 50 WHERE `name` = 'system/log' AND `path` = '/admin/system/logs'",
    [dirId],
  );

  const actions = await ensureRuleNodes(pool, 'monitor/online', [
    { name: 'monitor/online/index', title: 'auth.action.view' },
    { name: 'monitor/online/kick', title: 'monitor.online.kick' },
  ]);
  await grantRulesToRolesWith(pool, 'system/user/index', [dirId, onlineId, ...actions.values()]);
}

/**
 * 13) 系统配置补一份初始行。
 *
 * 全新库由 seedIfEmpty 整份写入；**已经跑过初始化的老库**在这里补齐 —— 之前
 * `system_config` 只有管理员实际改过的键，其余键读的时候回落到 DEFAULT_CONFIG。
 * 现在把默认值也落库，让「打开表就能看到系统有哪些配置项」对所有安装都成立。
 *
 * 只入不改（INSERT IGNORE + `uk_section_key`），管理员动过的值一条都不会被覆盖。
 * 做成一次性迁移而不是每次启动都补：`恢复默认` 删掉的行不该在重启后又被写回来，
 * 读取时回落默认值本来就够用。
 */
async function backfillSystemConfig(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'system_config'))) return;
  await pool.query(
    'INSERT IGNORE INTO `system_config` (`section`,`config_key`,`config_value`,`update_time`) VALUES ?',
    [defaultConfigRows(Math.floor(Date.now() / 1000))],
  );
}

/**
 * 会话表新增「登录所选部门」：作为本次会话的数据范围根。
 *
 * 登录页让用户在其部门子树里选一块（技术中心 → 前端组），选中的部门必须
 * 记进会话，后续所有列表接口才能按它裁剪。老会话没有这一列时按 0 处理，
 * 由部门范围逻辑回落成「按账号所属部门」，行为与改造前一致。
 */
async function addTokenScopeDepartment(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'token'))) return;
  if (!(await hasColumn(pool, 'token', 'scope_department_id'))) {
    await pool.query(
      "ALTER TABLE `token` ADD COLUMN `scope_department_id` int unsigned NOT NULL DEFAULT 0 COMMENT '登录所选部门，作为本次会话的数据范围根；0 = 按账号所属部门' AFTER `useragent`",
    );
  }
}

/**
 * 业务管理扩展：考勤管理 + 工资管理。
 *
 * 全新库的节点由 SEED_RULES（id 70-79）写入，这里按 name 幂等补齐存量库，
 * 所以老库升级和新库初始化最终得到的是同一棵树。授权锚点沿用订单列表：
 * 能查看订单的角色才算「能看业务管理」，且只补查看 / 新增 / 编辑三个粒度，
 * 与订单节点保持一致（种子里也没给管理员订单的删除按钮）。
 */
async function addBusinessHrMenus(pool: Pool): Promise<void> {
  const businessDir = await ruleIdByName(pool, 'business');
  if (!businessDir) return;

  const ts = Math.floor(Date.now() / 1000);
  const modules = [
    { name: 'business/attendance', title: 'layout.menu.attendance', path: '/admin/attendance', icon: 'clock' },
    { name: 'business/salary', title: 'layout.menu.salary', path: '/admin/salary', icon: 'wallet' },
  ] as const;

  const grantIds: number[] = [];
  for (const item of modules) {
    let menuId = await ruleIdByName(pool, item.name);
    if (!menuId) {
      const [inserted] = await pool.query<ResultSetHeader>(
        "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?, 'menu', ?, ?, ?, ?, 0, 1, ?, ?)",
        [businessDir, item.title, item.name, item.path, item.icon, ts, ts],
      );
      menuId = inserted.insertId;
    }
    if (!menuId) continue;

    const actions = await ensureRuleNodes(pool, item.name, [
      { name: `${item.name}/index`, title: 'auth.action.view' },
      { name: `${item.name}/add`, title: 'auth.action.add' },
      { name: `${item.name}/edit`, title: 'auth.action.edit' },
      { name: `${item.name}/del`, title: 'auth.action.delete' },
    ]);
    grantIds.push(menuId);
    for (const action of ['index', 'add', 'edit'] as const) {
      const id = actions.get(`${item.name}/${action}`) ?? 0;
      if (id > 0) grantIds.push(id);
    }
  }
  await grantRulesToRolesWith(pool, 'business/orders/index', grantIds);
}

/**
 * 把考勤工具条上的五个操作拆成独立权限节点。
 *
 * 之前它们是借别人的节点：导入挂 `add`、导出挂 `index`、批量修改与离职扣除挂
 * `edit`、设置压根没有节点（纯前端抽屉）。结果就是「能改一天时长」等于「能批量
 * 改、能给离职的人扣钱」，想只放开其中一项也无从下手。
 *
 * 升级必须保持行为不变，所以按**原来的锚点**回授，不按角色名猜：
 *   · 有 `add`   → 补导入（原 import.post 要求 add）
 *   · 有 `index` → 补导出、设置（原导出要求 index，设置无校验、能进页面就能开）
 *   · 有 `edit`  → 补批量修改、离职扣除（原两个写接口都要求 edit），顺带补设置
 *     （模板上传/删除原本也挂在 edit 下，免得升级后打开设置抽屉传不了模板）。
 * 之后想收窄（比如「只让主管扣钱」）就在菜单管理里取消勾选。
 */
async function addAttendanceActionRuleNodes(pool: Pool): Promise<void> {
  const nodes = await ensureRuleNodes(pool, 'business/attendance', [
    { name: 'business/attendance/import', title: 'auth.action.import' },
    { name: 'business/attendance/export', title: 'auth.action.export' },
    { name: 'business/attendance/batch', title: 'auth.action.batch' },
    { name: 'business/attendance/deduct', title: 'auth.action.deduct' },
    { name: 'business/attendance/settings', title: 'auth.action.settings' },
  ]);
  const pick = (...names: string[]): number[] =>
    names.map((name) => nodes.get(`business/attendance/${name}`) ?? 0).filter((id) => id > 0);

  await grantRulesToRolesWith(pool, 'business/attendance/add', pick('import'));
  await grantRulesToRolesWith(pool, 'business/attendance/index', pick('export', 'settings'));
  await grantRulesToRolesWith(pool, 'business/attendance/edit', pick('batch', 'deduct', 'settings'));
}

/**
 * 账号 ↔ 项目 多对多映射。
 *
 * 界面把 department 称作「项目」，一个账号可以勾多个；user.department_id 仍是
 * 「主项目」，继续承担数据范围判定（见 department-scope.ts），这张表只补充
 * 额外的归属关系。历史数据按主项目回填，老账号升级后不会出现「一个项目都没有」。
 */
async function addUserProjects(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'user_department'))) {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS \`user_department\` (
        \`user_id\` int unsigned NOT NULL COMMENT 'user.id',
        \`department_id\` int unsigned NOT NULL COMMENT 'department.id（界面上的项目）',
        UNIQUE KEY \`uk_user_department\` (\`user_id\`, \`department_id\`),
        KEY \`idx_department\` (\`department_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='账号项目映射表'`,
    );
  }
  if (!(await tableExists(pool, 'user'))) return;
  await pool.query(
    'INSERT IGNORE INTO `user_department` (`user_id`,`department_id`) SELECT `id`,`department_id` FROM `user` WHERE `department_id` > 0',
  );
}

/**
 * 界面口径从「部门」换成「项目」：已装机的库里 language_value 存的是旧文案，
 * 单纯 INSERT IGNORE 新种子不会覆盖它们，所以这里按旧值逐条刷新。
 * 管理员在语言管理里改过的译文因为值不匹配，会原样保留。
 */
async function relabelDepartmentAsProject(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await applyLanguageOverrides(pool, [
    ['auth.dept.add', 'zh', '新增部门', '新增项目'],
    ['auth.dept.add', 'en', 'New department', 'New project'],
    ['auth.dept.addChild', 'zh', '新增子部门', '新增子项目'],
    ['auth.dept.addChild', 'en', 'Add sub-department', 'Add sub-project'],
    ['auth.dept.deleteHint', 'zh', '顶级部门，以及有子部门或成员的部门不能删除', '顶级项目，以及有子项目或成员的项目不能删除'],
    ['auth.dept.deleteHint', 'en', 'Top-level departments and those with sub-departments or members cannot be deleted', 'Top-level projects and those with sub-projects or members cannot be deleted'],
    ['auth.dept.detailTitle', 'zh', '部门详情', '项目详情'],
    ['auth.dept.detailTitle', 'en', 'Department details', 'Project details'],
    ['auth.dept.edit', 'zh', '编辑部门', '编辑项目'],
    ['auth.dept.edit', 'en', 'Edit department', 'Edit project'],
    ['auth.dept.empty', 'zh', '还没有部门', '还没有项目'],
    ['auth.dept.empty', 'en', 'No departments yet', 'No projects yet'],
    ['auth.dept.keyword', 'zh', '搜索部门名称', '搜索项目名称'],
    ['auth.dept.keyword', 'en', 'Search department', 'Search project'],
    ['auth.dept.name', 'zh', '部门名称', '项目名称'],
    ['auth.dept.parent', 'zh', '上级部门', '上级项目'],
    ['auth.dept.parent', 'en', 'Parent department', 'Parent project'],
    ['auth.dept.root', 'zh', '顶级部门', '顶级项目'],
    ['auth.dept.rootDeleteLocked', 'zh', '顶级部门不能删除', '顶级项目不能删除'],
    ['auth.dept.rootDeleteLocked', 'en', 'Top-level departments cannot be deleted', 'Top-level projects cannot be deleted'],
    ['auth.dept.rootStatusLocked', 'zh', '顶级部门始终启用，不能停用', '顶级项目始终启用，不能停用'],
    ['auth.dept.rootStatusLocked', 'en', 'Top-level departments are always enabled and cannot be disabled', 'Top-level projects are always enabled and cannot be disabled'],
    ['auth.dept.statusHint', 'zh', '停用后不能给新账号选这个部门，已有成员不受影响', '停用后不能给新账号选这个项目，已有成员不受影响'],
    ['auth.dept.statusHint', 'en', 'Disabled departments cannot be picked for new accounts; existing members are unaffected', 'Disabled projects cannot be picked for new accounts; existing members are unaffected'],
    ['auth.dept.title', 'zh', '部门管理', '项目管理'],
    ['auth.dept.title', 'en', 'Departments', 'Projects'],
    ['auth.notice.scopeDepartment', 'zh', '指定部门', '指定项目'],
    ['auth.notice.scopeDepartment', 'en', 'Departments', 'Projects'],
    ['auth.notice.targetDepartment', 'zh', '通知部门', '通知项目'],
    ['auth.notice.targetDepartment', 'en', 'Departments', 'Projects'],
    ['auth.user.assignDepartment', 'zh', '分配部门', '分配项目'],
    ['auth.user.assignDepartment', 'en', 'Assign department', 'Assign projects'],
    ['auth.user.assignDepartmentHint', 'zh', '只能把账号分配到本部门及下级部门', '可为一个账号选择多个项目，且只能选本项目及下级项目'],
    ['auth.user.assignDepartmentHint', 'en', 'You can only assign accounts to your department or its sub-departments', 'You can assign multiple projects to an account, limited to your project and its sub-projects'],
    ['auth.user.assignDepartmentTitle', 'zh', '分配部门', '分配项目'],
    ['auth.user.assignDepartmentTitle', 'en', 'Assign department', 'Assign projects'],
    ['auth.user.department', 'zh', '部门', '项目'],
    ['auth.user.department', 'en', 'Department', 'Project'],
    ['auth.user.departmentAll', 'zh', '全部部门', '全部项目'],
    ['auth.user.departmentAll', 'en', 'All departments', 'All projects'],
    ['auth.user.departmentHint', 'zh', '部门决定可见的数据范围：本部门及下级部门', '一个账号可归属多个项目；项目决定可见的数据范围：本项目及下级项目'],
    ['auth.user.departmentHint', 'en', 'Departments define visible data: your department and its sub-departments', 'An account can belong to multiple projects; projects define visible data: your project and its sub-projects'],
    ['auth.user.departmentScope', 'zh', '本部门及下级部门', '本项目及下级项目'],
    ['auth.user.departmentScope', 'en', 'My department & below', 'My project & below'],
    ['auth.user.departmentSearch', 'zh', '搜索部门名称', '搜索项目名称'],
    ['auth.user.departmentSearch', 'en', 'Search department', 'Search project'],
    ['auth.user.scopeHint', 'zh', '仅可查看本部门及下级部门的数据', '仅可查看本项目及下级项目的数据'],
    ['auth.user.scopeHint', 'en', 'Only data from your department and its sub-departments is visible', 'Only data from your project and its sub-projects is visible'],
    ['layout.menu.departments', 'zh', '部门管理', '项目管理'],
    ['layout.menu.departments', 'en', 'Departments', 'Projects'],
    ['layout.profile.department', 'zh', '部门', '项目'],
    ['layout.profile.department', 'en', 'Department', 'Project'],
    ['monitor.module.department', 'zh', '部门管理', '项目管理'],
    ['monitor.module.department', 'en', 'Departments', 'Projects'],
  ]);
}

/**
 * 每页条数改成「手工输入，-1 = 不分页」。
 *
 *   1. 页脚「共 N 条 · 不分页」是新词条，INSERT IGNORE 即可新增；
 *   2. 设置里的说明是改值（旧文案讲的是 21 条分 2 页的例子），
 *      INSERT IGNORE 不会覆盖已存在的旧句子，所以按旧值再刷一次。
 * 管理员在语言管理里改过的译文不受影响（WHERE 带了原值）。
 */
async function syncSalaryPageSizeEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  if (!(await tableExists(pool, 'language_entry'))) return;

  await applyLanguageOverrides(pool, [
    [
      'layout.salary.settings.pageSizeHint',
      'zh',
      '按每页条数分页：例如共 21 条、每页 20 条时分为 2 页（第一页 20 条，第二页 1 条）。',
      '手工输入每页显示多少条（1 ~ 500）。填 -1 表示不分页：当前筛选结果一次全部显示，页脚只保留总条数。',
    ],
    [
      'layout.salary.settings.pageSizeHint',
      'en',
      'Pages are split by this size: with 21 rows and 20 rows per page you get 2 pages (20 + 1).',
      'Enter how many rows each page shows (1–500). Enter -1 for no pagination: every filtered row appears at once and the footer only shows the total.',
    ],
  ]);
}

/**
 * 工资模板的「对应关系」：模板列 → 系统字段。
 *
 * 存 JSON 文本（键是列号），模板原件一个字节都不动；空值表示还没配，
 * 导出时沿用「按表头文字自动识别」，所以升级后旧模板不需要重新上传。
 */
async function addSalaryTemplateMappingColumn(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'salary_export_template'))) return;

  if (!(await hasColumn(pool, 'salary_export_template', 'mapping'))) {
    await pool.query(
      "ALTER TABLE `salary_export_template` ADD COLUMN `mapping` text NULL COMMENT '列对应关系 JSON：{headerRow, columns:{列号:字段}}，空 = 按表头文字自动识别' AFTER `size`",
    );
  }
}

/**
 * 工资导出模板按项目区分：模板表加 `department_id`。
 *
 * 老模板一律置 0（通用）：升级后所有项目都还看得到、导得出来，
 * 想归到某个项目就删掉重新上传 —— 版式归属只有上传的人知道，系统猜不出来。
 */
async function addSalaryTemplateDepartment(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'salary_export_template'))) return;

  if (!(await hasColumn(pool, 'salary_export_template', 'department_id'))) {
    await pool.query(
      "ALTER TABLE `salary_export_template` ADD COLUMN `department_id` int unsigned NOT NULL DEFAULT 0 COMMENT '模板归属项目 department.id（顶级项目），0 = 通用模板' AFTER `mapping`",
    );
  }
}

const MIGRATIONS: readonly Migration[] = [
  { name: '2026-11-15-drop-user-type', run: dropUserType },
  { name: '2026-11-15-add-user-department', run: addUserDepartment },
  { name: '2026-11-15-rename-roles', run: renameRoles },
  { name: '2026-11-15-add-department-menu', run: addDepartmentMenu },
  { name: '2026-11-15-open-operation-log', run: openOperationLog },
  { name: '2026-11-15-assign-default-role', run: assignDefaultRole },
  { name: '2026-11-15-tidy-menu-weights', run: tidyMenuWeights },
  { name: '2026-11-15-add-role-code', run: addRoleCode },
  { name: '2026-11-15-add-language-menu', run: addLanguageMenu },
  { name: '2026-11-15-import-language-entries', run: importLanguageEntries },
  { name: '2026-11-15-add-language-entry-type', run: addLanguageEntryType },
  { name: '2026-11-15-sync-language-seed-entries', run: syncLanguageSeedEntries },
  { name: '2026-11-15-refresh-scope-language-entries', run: refreshScopeLanguageEntries },
  // 语言管理页新增「同步说明 / 语言代码提示」两条文案，补进词条表后才能在这里翻译。
  { name: '2026-11-15-sync-language-tip-entries', run: syncLanguageSeedEntries },
  // 语言代码不再需要在 nuxt.config 里注册，旧提示的说法已经过时。
  { name: '2026-11-15-refresh-language-code-hint', run: refreshLanguageCodeHint },
  // 品牌名统一到 app.title，顶栏那条重复词条删掉。
  { name: '2026-11-16-drop-header-brand-entry', run: dropHeaderBrandEntry },
  // 系统监控：审计列 / 登录日志表 / 会话元数据 → 菜单与授权 → 新词条入库。
  // 顺序不能反：词条同步依赖结构迁移已建好的表，菜单节点标题也依赖词条就位。
  { name: '2026-11-16-add-monitor-schema', run: addMonitorSchema },
  { name: '2026-11-16-add-system-monitor-menu', run: addSystemMonitorMenu },
  { name: '2026-11-16-sync-monitor-language-entries', run: syncLanguageSeedEntries },
  // 个人中心改版：安全设置 / 第三方账号 / 基本信息的新文案入库，语言管理里才能改。
  { name: '2026-11-16-sync-profile-language-entries', run: syncLanguageSeedEntries },
  // 操作日志详情改为右侧抽屉 + 报文按钮组：补复制相关文案，清掉不再使用的分区标题。
  { name: '2026-11-18-sync-log-drawer-entries', run: syncOperationLogDrawerEntries },
  // 操作日志抽屉：请求 / 响应拆成两块，各自带切换按钮和复制按钮。
  { name: '2026-11-18-split-log-payload-sections', run: syncSplitPayloadSectionEntries },
  // 系统配置页：新词条 + 菜单标题「基础设置」→「系统配置」。
  { name: '2026-11-18-sync-system-config-entries', run: syncSystemConfigEntries },
  // 系统配置：维护模式 / 开放注册的开关文案与维护页词条。
  { name: '2026-11-18-sync-access-config-entries', run: syncAccessConfigEntries },
  // 品牌名统一到系统配置 site.name，语言管理里的 app.title 删除。
  { name: '2026-11-18-drop-app-title-entry', run: dropAppTitleEntry },
  // 网站配置改为图片上传，清掉旧的 URL 占位文案并刷新 LOGO 说明。
  { name: '2026-11-18-cleanup-site-image-entries', run: cleanupSiteImageLanguageEntries },
  // 邮件/存储配置上线，补词条并删除旧的占位文案。
  { name: '2026-11-19-sync-mail-storage-config-entries', run: syncMailStorageConfigEntries },
  { name: '2026-11-19-backfill-mail-storage-entries', run: backfillMailStorageConfigEntries },
  { name: '2026-11-19-sync-copyright-visible-entries', run: syncCopyrightVisibleEntries },
  // 通知公告：建表 + 菜单/按钮权限 + 词条同步。
  { name: '2026-11-19-add-notice-module', run: addNoticeModule },
  { name: '2026-11-19-sync-notice-entries', run: syncLanguageSeedEntries },
  // 补 titlePlaceholder：上面那条迁移已执行过的库需要再同步一次种子。
  { name: '2026-11-19-backfill-notice-title-placeholder', run: syncLanguageSeedEntries },
  // 顶部公告条的 prev/next 文案：同步种子即可，幂等（规避热重载旧产物漏词）。
  { name: '2026-11-19-sync-top-notice-entries', run: syncLanguageSeedEntries },
  // 系统配置新增「环境配置」「SEO 配置」两个区块：同步词条，语言管理里才能翻译。
  { name: '2026-11-20-sync-env-seo-entries', run: syncLanguageSeedEntries },
  // 公告正文升级富文本：text(64KB) 不够存 HTML，老库扩到 mediumtext。
  { name: '2026-11-20-widen-notice-content', run: widenNoticeContent },
  // 同步富文本编辑器与公告详情页的新词条。
  { name: '2026-11-20-sync-notice-detail-entries', run: syncLanguageSeedEntries },
  // 系统配置初始行落库：老库补齐默认值（只入不改），与全新安装保持一致。
  { name: '2026-11-21-backfill-system-config', run: backfillSystemConfig },
  // 用户管理新增导入 / 导出：同步抽屉、策略、预览与结果提示的新词条。
  { name: '2026-11-22-sync-user-import-entries', run: syncLanguageSeedEntries },
  // 登录所选部门记入会话：老 token 表补列，作为本次会话数据范围根。
  { name: '2026-11-22-add-token-scope-department', run: addTokenScopeDepartment },
  // 初始口令加固：补 must_change_password 列，并把仍在使用旧版默认口令的种子账号标记为必须改密。
  { name: '2026-11-22-harden-seeded-credentials', run: hardenSeededCredentials },
  // 强制改密引导用到的提示文案：同步种子，老库的语言管理里才有这几条可翻译。
  { name: '2026-11-22-sync-password-policy-entries', run: syncLanguageSeedEntries },
  // 找回密码支持「用户名或邮箱」+ 邮件配置自检按钮：同步新词条。
  { name: '2026-11-22-sync-password-reset-mail-entries', run: syncLanguageSeedEntries },
  // 公告富文本 XSS：存量正文按白名单重写（只改含危险结构的行）。
  { name: '2026-11-22-sanitize-announcement-html', run: sanitizeAnnouncementContent },
  // 公网 IP 归属地兜底文案：同步 monitor.location.public，语言管理里才能翻译。
  { name: '2026-11-23-sync-ip-location-public-entry', run: syncLanguageSeedEntries },
  // 业务管理新增考勤 / 工资：补菜单与授权，再把新词条同步到语言管理。
  { name: '2026-11-27-add-business-hr-menus', run: addBusinessHrMenus },
  { name: '2026-11-27-sync-business-hr-entries', run: syncLanguageSeedEntries },
  // 考勤改为按人员查看的月历：新增人员选择 / 本月 / 休息 / 星期词条。
  { name: '2026-11-28-sync-attendance-calendar-entries', run: syncLanguageSeedEntries },
  // 考勤设置：上下班时间、迟到/早退容错分钟与导入报表相关词条。
  { name: '2026-11-28-sync-attendance-settings-entries', run: syncLanguageSeedEntries },
  // 界面口径「部门」→「项目」：新种子入库 + 存量译文按旧值刷新。
  { name: '2026-11-28-relabel-department-as-project', run: relabelDepartmentAsProject },
  // 一个账号可选多个项目：新增映射表，历史账号按主项目回填。
  { name: '2026-11-28-add-user-projects', run: addUserProjects },
  // 考勤新增「项目」筛选：补项目名称与项目字段相关词条。
  { name: '2026-11-28-sync-attendance-project-entries', run: syncLanguageSeedEntries },
  // 考勤项目下拉改用「项目管理」的顶级项目：清掉不再使用的演示项目名，补空态文案。
  { name: '2026-11-28-sync-attendance-project-source', run: syncAttendanceProjectSource },
  // 考勤人员下拉改为按项目取账号：补「暂无可选人员」词条。
  { name: '2026-11-28-sync-attendance-person-entries', run: syncLanguageSeedEntries },
  // 钉钉考勤导入：账号加身份证号、新增按人按天的打卡表。
  { name: '2026-11-28-add-user-id-card', run: addUserIdCard },
  { name: '2026-11-28-add-attendance-day', run: addAttendanceDay },
  // 导入 / 判定规则相关文案。
  { name: '2026-11-28-sync-attendance-import-entries', run: syncLanguageSeedEntries },
  // 人员管理新增「职位」：补字段，并把表单/导入模板用到的词条同步到语言管理。
  { name: '2026-11-28-add-user-position', run: addUserPosition },
  { name: '2026-11-28-sync-user-position-entries', run: syncLanguageSeedEntries },
  // 人员管理新增银行信息：开户行名称 / 工资银行账号 / 银行行号。
  { name: '2026-11-28-add-user-bank-fields', run: addUserBankFields },
  { name: '2026-11-28-sync-user-bank-entries', run: syncLanguageSeedEntries },
  // 涉密资料改为密文落库：先加宽列（密文比明文长），再加密存量值。
  // 顺序不能反 —— 列宽不够时加密会把密文截断，等于把数据永久写坏。
  { name: '2026-11-28-widen-user-secret-columns', run: widenUserSecretColumns },
  { name: '2026-11-28-encrypt-user-secrets', run: encryptUserSecrets },
  { name: '2026-11-28-sync-sensitive-entries', run: syncLanguageSeedEntries },
  // 考勤详情支持手动改时长：加两列人工值，并同步相关词条。
  { name: '2026-11-29-add-attendance-manual-hours', run: addAttendanceManualHours },
  { name: '2026-11-29-sync-attendance-manual-entries', run: syncLanguageSeedEntries },
  // 考勤导出模板（表由 schema.ts 的 CREATE TABLE IF NOT EXISTS 建好），
  // 这里只把「导出模板 / 导出弹窗」的新文案灌进词条表，语言管理里才能改。
  { name: '2026-11-29-sync-attendance-export-entries', run: syncLanguageSeedEntries },
  // 导出弹窗支持「调整人员顺序」，同步排序弹窗的这批文案。
  { name: '2026-11-29-sync-attendance-order-entries', run: syncLanguageSeedEntries },
  // 人员顺序改为按月各存一份：补月份下拉的文案，并把 orderHint 更新成新说法。
  { name: '2026-11-29-sync-attendance-order-month-entries', run: syncAttendanceOrderMonthEntries },
  // 人员管理新增「考勤工资 / 实际工资」：先加列（可空），再同步列表、表单、导入导出的文案。
  { name: '2026-11-30-add-user-salary-fields', run: addUserSalaryFields },
  { name: '2026-11-30-sync-user-salary-entries', run: syncLanguageSeedEntries },
  // 分配角色 / 分配项目拆成独立节点：老库插入节点，并把已有「编辑」权限的角色补齐。
  { name: '2026-12-01-add-user-assign-rule-nodes', run: addUserAssignRuleNodes },
  { name: '2026-12-01-sync-user-assign-entries', run: syncLanguageSeedEntries },
  // 缺「上午下班」或「下午上班」也算一天：刷新设置里这条规则的说法。
  { name: '2026-12-02-sync-attendance-middle-rule', run: syncAttendanceMiddleRuleEntries },
  // 考勤详情新增「恢复考勤」按钮：补按钮、提示与成功提示三条文案。
  { name: '2026-12-02-sync-attendance-restore-entries', run: syncLanguageSeedEntries },
  // 「加班晚走也算一天」的勾选项：补上这两条新词条。
  { name: '2026-12-02-sync-attendance-late-stay-entries', run: syncLanguageSeedEntries },
  // 项目归属只留 user_department 一处真相：回填主项目标记后删掉 user.department_id。
  { name: '2026-12-02-migrate-user-departments', run: migrateUserDepartments },
  // 离职扣除：账号表加「离职日期」「离职扣除金额」，并按当前语言包补词条。
  { name: '2026-12-02-add-user-deduction-fields', run: addUserDeductionFields },
  { name: '2026-12-02-sync-attendance-deduction-entries', run: syncLanguageSeedEntries },
  // 上一条执行时 dev 热重载可能还拿着旧的种子产物（只写进了记账表、词条没进库），
  // 再跑一次纯 INSERT IGNORE 的种子导入，正常部署时是空操作。
  { name: '2026-12-02-sync-attendance-deduction-entries-retry', run: syncLanguageSeedEntries },
  // 差价改为「(考勤工资 − 实际工资) × 考勤天数」：补「考勤工时 / 考勤天数」两条词条，
  // 并把设置说明与预览那句改成新口径。
  { name: '2026-12-02-sync-deduction-difference-rule', run: syncDeductionDifferenceRule },
  // 用户管理新增「项目 / 角色筛选」与「批量修改角色 / 项目」：这批按钮、弹窗与提示文案。
  { name: '2026-12-02-sync-user-batch-assign-entries', run: syncLanguageSeedEntries },
  // 系统管理新增「职位管理」：按项目管理建菜单与四个按钮，并给能管项目/账号的角色授权。
  { name: '2026-12-02-add-position-menu', run: addPositionMenu },
  // 职位管理的界面词条（菜单名、表单、空态、范围提示）。
  { name: '2026-12-02-sync-position-entries', run: syncLanguageSeedEntries },
  // 用户表单的「职位」改成按项目选的下拉：提示、空态、原职位兜底三句文案。
  { name: '2026-12-03-sync-user-position-entries', run: syncLanguageSeedEntries },
  // 「项目管理」改名「部门管理」，同时开放顶级部门的启停用与删除：菜单、页面、空态与删除提示。
  { name: '2026-12-03-sync-department-rename-entries', run: syncDepartmentRenameEntries },
  // 离职扣除只保留「扣金额」：删掉扣差价与离职日期的词条，改掉带两条线口径的文案。
  { name: '2026-12-03-sync-attendance-amount-only-entries', run: syncAttendanceAmountOnlyEntries },
  // 工资表去掉「账号」列，搜索框提示同步去掉「/ 账号」。
  { name: '2026-12-03-sync-salary-search-entry', run: syncSalarySearchEntry },
  // 工具箱 → 内容对比：新增菜单目录 / 页面 / 查看按钮，按「能管账号」授权。
  { name: '2026-12-04-add-toolbox-menu', run: addToolboxMenu },
  // 工具箱页面的分隔方式、两侧输入与三项统计结果文案。
  { name: '2026-12-04-sync-toolbox-entries', run: syncLanguageSeedEntries },
  // 自定义分隔符示例里的 `||` 触发 i18n 复数解析错误，改成不含竖线的写法。
  { name: '2026-12-04-fix-toolbox-placeholder', run: fixToolboxPlaceholderEntries },
  // 上下班时间支持按月单独设置：补月份切换相关词条（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-04-sync-attendance-month-rules-entries', run: syncLanguageSeedEntries },
  // 考勤工具条五个操作拆成独立权限节点（导入 / 导出 / 批量修改 / 离职扣除 / 设置）。
  { name: '2026-12-04-add-attendance-action-nodes', run: addAttendanceActionRuleNodes },
  // 上面五个节点的标题文案（导入钉钉考勤 / 导出考勤 / 批量修改 / 离职扣除 / 设置）。
  { name: '2026-12-04-sync-attendance-action-entries', run: syncLanguageSeedEntries },
  // 工资表新增「实际最终工资 / 差价 / 最终差价」相关文案（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-04-sync-salary-diff-entries', run: syncLanguageSeedEntries },
  // 工资列表新增「每页条数 / 每页小计」规则：设置里的说明与小计行文案（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-04-sync-salary-paging-entries', run: syncLanguageSeedEntries },
  // 工资发放按项目隔离：加 department_id、改主键，旧记录按顶级项目扩散。
  { name: '2026-12-04-salary-payout-per-department', run: salaryPayoutPerDepartment },
  // 发放弹窗的项目选择与说明文案。
  { name: '2026-12-04-sync-salary-payout-entries', run: syncLanguageSeedEntries },
  // 每页条数改为手工输入（-1 = 不分页）：新增页脚提示，并按旧值刷新设置说明。
  { name: '2026-12-04-sync-salary-page-size-entries', run: syncSalaryPageSizeEntries },
  // 工资模板「对应关系」：给模板表加 mapping 列（旧模板仍按表头文字自动识别）。
  { name: '2026-12-04-salary-template-mapping', run: addSalaryTemplateMappingColumn },
  // 对应关系弹窗的按钮、说明与字段文案（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-04-sync-salary-mapping-entries', run: syncLanguageSeedEntries },
  // 工资设置新增「扣除工资」：账号表加 deduction_salary 列，并同步相关文案。
  { name: '2026-12-04-add-user-deduction-salary', run: addUserDeductionSalary },
  { name: '2026-12-04-sync-salary-deduction-entries', run: syncLanguageSeedEntries },
  // 对应关系新增「自增编号 / 考勤最终工资」字段：同步下拉文案（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-04-sync-salary-mapping-extra-entries', run: syncLanguageSeedEntries },
  // 工资分页从「列表翻页」改成「导出分段」：按旧值刷新设置里的提示文案。
  { name: '2026-12-05-salary-export-paging-entries', run: refreshSalaryExportPagingEntries },
  // 考勤设置新增「导出分页」：每页人数相关文案（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-05-sync-attendance-export-paging-entries', run: syncLanguageSeedEntries },
  // 工资导出模板按项目区分：模板表加 department_id（旧模板置 0 = 通用）。
  { name: '2026-12-05-salary-template-department', run: addSalaryTemplateDepartment },
  // 模板按项目区分的说明与「通用」标签文案（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-05-sync-salary-template-scope-entries', run: syncLanguageSeedEntries },
  // 模板对应关系新增「Excel 公式」输入：同步说明与示例文案（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-05-sync-salary-template-formula-entries', run: syncLanguageSeedEntries },
  // 公式说明扩成「字段名 + if 判断」：已入库的旧说明按 key 覆盖成新口径。
  { name: '2026-12-05-refresh-salary-template-formula-entries', run: refreshSalaryTemplateFormulaEntries },
  // 公式要带 = 才算公式、不带 = 按文本填（可写 {你好{5}} 限定行数）：说明与占位按旧值刷新。
  { name: '2026-12-05-refresh-salary-template-text-entries', run: refreshSalaryTemplateTextEntries },
  // 映射弹窗新增「写法速查」表格：标题、表头与各行说明（纯新增，INSERT IGNORE 即可）。
  { name: '2026-12-05-sync-salary-formula-help-entries', run: syncLanguageSeedEntries },
  // 对应关系下拉的「扣除工资（元/月）」改成「扣除工资」：带单位会被当成公式字段名（纯新增词条）。
  { name: '2026-12-05-sync-salary-mapping-deduction-entries', run: syncLanguageSeedEntries },
  // 公式引用没配列的字段按人代入数值：速查表底部的提醒按旧值补上新口径。
  { name: '2026-12-05-refresh-salary-formula-value-entries', run: refreshSalaryFormulaValueEntries },
  // if 条件在导出时判好、Excel 里不再出现 IF：速查表说明按旧值刷新。
  { name: '2026-12-05-refresh-salary-formula-if-entries', run: refreshSalaryFormulaIfEntries },
];

/**
 * 工具箱 → 内容对比：存量实例上补菜单目录、页面与查看按钮。
 *
 * 新库由 SEED_RULES 直接建好这四个节点，这里按节点名 upsert，避免已有安装的
 * 角色授权指向不存在的 id。锚点沿用「能看用户列表」：普通用户本来就没有后台
 * 管理入口，不该因为多了个本地小工具就被提权。
 */
async function addToolboxMenu(pool: Pool): Promise<void> {
  const ts = Math.floor(Date.now() / 1000);

  let dirId = await ruleIdByName(pool, 'tools');
  if (!dirId) {
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (0, 'menu_dir', 'layout.menu.toolbox', 'tools', '#group-tools', 'toolbox', 55, 1, ?, ?)",
      [ts, ts],
    );
    dirId = inserted.insertId;
  }
  if (!dirId) return;

  let menuId = await ruleIdByName(pool, 'tools/contentCompare');
  if (!menuId) {
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?, 'menu', 'layout.menu.contentCompare', 'tools/contentCompare', '/admin/tools/content-compare', 'compare', 0, 1, ?, ?)",
      [dirId, ts, ts],
    );
    menuId = inserted.insertId;
  }
  if (!menuId) return;

  const actions = await ensureRuleNodes(pool, 'tools/contentCompare', [
    { name: 'tools/contentCompare/index', title: 'auth.action.view' },
  ]);
  // 目录节点也要授权：少了它 buildMenuTree 会把内容对比提升成一级菜单。
  await grantRulesToRolesWith(pool, 'system/user/index', [
    dirId,
    menuId,
    ...actions.values(),
  ]);
}

/**
 * 邮件/存储配置补成真实表单：同步新词条，并清掉不再使用的占位文案。
 */
async function syncMailStorageConfigEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
  await dropLanguageEntries(pool, ['layout.systemConfig.placeholder']);
}

/**
 * 补导入邮件/存储词条。
 *
 * 上一条迁移执行时若 dev 热重载还拿着旧的种子编译产物，会只删旧键而没插入新键。
 * 这条再跑一次纯 INSERT IGNORE 的种子导入，幂等，正常部署也不会重复写入。
 */
async function backfillMailStorageConfigEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
}

/** 新增「显示版权声明」开关词条：同步种子即可，幂等。 */
async function syncCopyrightVisibleEntries(pool: Pool): Promise<void> {
  await syncLanguageSeedEntries(pool);
}

/** 通知公告：建表 + 菜单/按钮权限 + 授权。DDL 与 schema.ts 保持一致。 */
async function addNoticeModule(pool: Pool): Promise<void> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS \`announcement\` (
      \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
      \`title\` varchar(200) NOT NULL DEFAULT '' COMMENT '公告标题',
      \`category\` varchar(20) NOT NULL DEFAULT 'notice' COMMENT '分类：notice 通知 / bulletin 公告 / activity 活动',
      \`content\` mediumtext COMMENT '正文内容（富文本 HTML）',
      \`publish_time\` bigint NOT NULL DEFAULT 0 COMMENT '定时发布时间（秒），0 或过去时间 = 立即发布',
      \`is_top\` tinyint(1) NOT NULL DEFAULT 0 COMMENT '1 置顶',
      \`notify_method\` varchar(20) NOT NULL DEFAULT 'internal' COMMENT '通知方式：internal 站内信 / email 邮件 / sms 短信',
      \`notify_scope\` varchar(20) NOT NULL DEFAULT 'all' COMMENT '通知范围：all 全部 / department 指定部门 / role 指定角色',
      \`scope_ids\` varchar(500) NOT NULL DEFAULT '' COMMENT '范围目标 id，逗号分隔；all 时为空',
      \`status\` tinyint(1) NOT NULL DEFAULT 1 COMMENT '1 启用 / 0 停用',
      \`creator_id\` int unsigned NOT NULL DEFAULT 0 COMMENT '发布人 id',
      \`creator_name\` varchar(50) NOT NULL DEFAULT '' COMMENT '发布人名称',
      \`create_time\` bigint NOT NULL DEFAULT 0,
      \`update_time\` bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (\`id\`),
      KEY \`idx_publish_time\` (\`publish_time\`),
      KEY \`idx_category\` (\`category\`),
      KEY \`idx_status\` (\`status\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='通知公告表'`,
  );

  const ts = Math.floor(Date.now() / 1000);
  const systemDir = await ruleIdByName(pool, 'system');
  if (!systemDir) return;
  const existing = await ruleIdByName(pool, 'system/notice');
  let menuId = existing;
  if (!menuId) {
    const [inserted] = await pool.query<ResultSetHeader>(
      "INSERT INTO `permission_rule` (`pid`,`type`,`title`,`name`,`path`,`icon`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?, 'menu', 'layout.menu.notices', 'system/notice', '/admin/system/notices', 'notice', 55, 1, ?, ?)",
      [systemDir, ts, ts],
    );
    menuId = inserted.insertId;
  }
  if (!menuId) return;
  const actions = await ensureRuleNodes(pool, 'system/notice', [
    { name: 'system/notice/index', title: 'auth.action.view' },
    { name: 'system/notice/add', title: 'auth.action.add' },
    { name: 'system/notice/edit', title: 'auth.action.edit' },
    { name: 'system/notice/del', title: 'auth.action.delete' },
  ]);
  // 以「能看用户列表」为锚点：能管人的角色，自然也该能维护公告。
  await grantRulesToRolesWith(pool, 'system/user/index', [menuId, ...actions.values()]);
}

/**
 * 初始口令加固。
 *
 * 解决的是**存量实例**的问题：新版本已经不再写死口令，但升级上来的库里
 * `super / 123456` 还躺着，且没有任何机制要求改掉。两步：
 *
 *   ① 补 `must_change_password` 列（新库由 schema.ts 直接带，老库在这里补）；
 *   ② 把「口令不是 scrypt 哈希」或「仍然等于旧版默认口令 123456」的种子账号
 *      标记为必须改密。口令是哈希，没法反推强弱，只能拿已知的默认值逐个试 ——
 *      11 个账号 × 1 个候选 ≈ 0.7s，一次性迁移可以接受。
 *
 * 只标记、不重置：改别人的密码属于数据变更，交给人（登录后改密）来做。
 */
/**
 * 存量公告正文按白名单重写一遍。
 *
 * 为什么要动历史数据：净化只在「写入时」生效，库里已经躺着的 `<svg/onload>` 不会因为
 * 代码改了而消失 —— 打开那条公告的人照样中招。审计时提交的载荷已经手工删掉，
 * 但别人的库不一定。
 *
 * 判定用 `richHtmlLooksDangerous`（净化前后字符串是否相同）：相同说明本来就干净，
 * 一条 UPDATE 都不发；不同才回写。上线后第一次启动会把受影响的公告数打到日志里，
 * 运维据此确认「有没有被打过」。
 */
async function sanitizeAnnouncementContent(pool: Pool): Promise<void> {
  if (!(await tableExists(pool, 'announcement'))) return;

  interface NoticeRow extends RowDataPacket {
    id: number;
    content: string | null;
  }

  const [rows] = await pool.query<NoticeRow[]>('SELECT `id`,`content` FROM `announcement`');
  const repaired: number[] = [];
  for (const row of rows) {
    const raw = row.content ?? '';
    if (!richHtmlLooksDangerous(raw)) continue;
    await pool.query('UPDATE `announcement` SET `content` = ? WHERE `id` = ?', [
      sanitizeRichHtml(raw),
      row.id,
    ]);
    repaired.push(Number(row.id));
  }

  if (repaired.length > 0) {
    console.warn(
      `[security] 以下公告正文含会被浏览器执行的标记，已按白名单重写：#${repaired.join(', #')}`,
    );
  }
}

async function hardenSeededCredentials(pool: Pool): Promise<void> {
  if (!(await hasColumn(pool, 'user', 'must_change_password'))) {
    await pool.query(
      "ALTER TABLE `user` ADD COLUMN `must_change_password` tinyint(1) NOT NULL DEFAULT 0 COMMENT '1 = 首次登录必须改密（初始/重置口令）'",
    );
  }

  // 旧版种子写死的唯一口令。不要往这里加「猜测」：这张表只该包含**确定发布过**的值。
  const legacyDefault = '123456';
  const usernames = [...new Set([...SEED_ADMINS, ...SEED_USERS].map((item) => item.username))];

  interface CredentialRow extends RowDataPacket {
    id: number;
    username: string;
    password: string;
    must_change_password: number;
  }

  const [rows] = await pool.query<CredentialRow[]>(
    'SELECT `id`,`username`,`password`,`must_change_password` FROM `user` WHERE `username` IN (?)',
    [usernames],
  );

  const flagged: string[] = [];
  for (const row of rows) {
    if (Number(row.must_change_password) === 1) continue;

    const stored = String(row.password ?? '');
    // 非 scrypt 前缀 = 早期明文口令（见 verifyPassword 的兼容分支），必须换掉。
    const weak = !stored.startsWith('scrypt$') || (await verifyPassword(legacyDefault, stored));
    if (!weak) continue;

    await pool.query('UPDATE `user` SET `must_change_password` = 1 WHERE `id` = ?', [row.id]);
    flagged.push(row.username);
  }

  if (flagged.length > 0) {
    console.warn(
      `[security] 以下种子账号仍在使用旧版默认口令，已标记为「首次登录必须改密」：${flagged.join(', ')}`,
    );
  }
}

/**
 * 跑完所有未执行的迁移。失败直接抛，让启动失败 —— 半迁移的库比启动不了更难查。
 * 记录用 INSERT IGNORE：多进程同时启动时只有一个能写进去，另一个视为已完成。
 */
export async function runMigrations(pool: Pool): Promise<MigrationReport> {
  const [rows] = await pool.query<NameRow[]>('SELECT `name` FROM `schema_migration`');
  const done = new Set(rows.map((row) => row.name));
  const applied: string[] = [];

  for (const migration of MIGRATIONS) {
    if (done.has(migration.name)) continue;
    await migration.run(pool);
    await pool.query('INSERT IGNORE INTO `schema_migration` (`name`,`applied_time`) VALUES (?,?)', [
      migration.name,
      Math.floor(Date.now() / 1000),
    ]);
    applied.push(migration.name);
  }

  if (applied.length > 0) {
    console.info(`[db] 已执行一次性迁移：${applied.join(', ')}`);
  }

  return { applied };
}
