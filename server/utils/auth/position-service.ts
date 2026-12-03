/**
 * 职位字典的读写。
 *
 * 数据形状与「项目管理」刻意保持一致：职位挂在项目（department）下，
 * 同一项目内名称唯一，排序用 weigh、启停用 status。区别只有一点 ——
 * 项目树自己撑起组织架构（pid 递归、范围推导都绕着它转），职位没有下级，
 * 也不参与任何权限判定：它只是一个「这个项目里有哪些岗位」的字典。
 *
 * 可见范围不在这里另算一份：一律接收 department-scope 推导出的 `scope`。
 * 但「项目管理」页只返回范围内的部门，职位页需要把**上级项目**也画出来
 * （架设队的管理员要看见自己在石家庄炼化下面），所以这里多一个
 * `collectVisibleDepartmentRows`：范围内 editable，祖先只用于显示层级。
 */
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import { getDepartmentRow } from './department-service';
import { isDepartmentVisible, type DepartmentScope } from './department-scope';

export interface PositionItem {
  id: number;
  departmentId: number;
  name: string;
  weigh: number;
  status: number;
  createTime: number;
  updateTime: number;
}

interface PositionDbRow extends RowDataPacket {
  id: number;
  department_id: number;
  name: string;
  weigh: number;
  status: number;
  create_time: number;
  update_time: number;
}

export interface PositionDepartmentRow {
  id: number;
  pid: number;
  name: string;
  weigh: number;
  status: number;
}

export interface PositionDepartmentOption extends PositionDepartmentRow {
  /** true = 在当前账号的可见范围内（可以在这儿建/改职位） */
  inScope: boolean;
  /** 直属职位数；祖先节点不统计（它的数据不在我的范围里） */
  positionCount: number;
}

/**
 * 可见部门 + 祖先节点。纯函数，不连库。
 *
 * `departmentIds === null`（超管）→ 全部部门都是 inScope；
 * 否则只把范围内的部门标 inScope，它们的祖先补进结果但标 false。
 * 祖先顺着 pid 往上走，带 seen：脏数据成环时只停，不会无限循环。
 *
 * 顺序沿用入参顺序（SQL 已按 weigh/id 排好），前端拼树时会再排一次。
 */
export function collectVisibleDepartmentRows<T extends PositionDepartmentRow>(
  rows: ReadonlyArray<T>,
  departmentIds: number[] | null,
): Array<T & { inScope: boolean }> {
  if (departmentIds === null) return rows.map((row) => ({ ...row, inScope: true }));

  const visible = new Set(departmentIds.map((id) => Number(id)));
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const included = new Set<number>();

  for (const id of visible) {
    if (!byId.has(id)) continue;
    included.add(id);
    let current = byId.get(id);
    const seen = new Set<number>([id]);
    // 往上补祖先：只补「能查到的那一段」，父级缺失就停在这里。
    while (current && Number(current.pid) > 0) {
      const parentId = Number(current.pid);
      if (seen.has(parentId)) break;
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      included.add(parentId);
      current = parent;
    }
  }

  return rows
    .filter((row) => included.has(Number(row.id)))
    .map((row) => ({ ...row, inScope: visible.has(Number(row.id)) }));
}

export interface PositionInput {
  name: string;
  departmentId: number;
  weigh: number;
  status: number;
}

/** 入参归一化 + 校验。纯函数：前端校验被绕过时，这里是最后一道闸。 */
export function normalizePositionInput(raw: unknown): PositionInput {
  const body = (raw ?? {}) as Record<string, unknown>;

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) throw new ApiError('职位名称不能为空');
  if (name.length > 50) throw new ApiError('职位名称不能超过 50 个字符');

  const departmentId = Number(body.departmentId);
  if (!Number.isInteger(departmentId) || departmentId <= 0) {
    throw new ApiError('请选择所属项目');
  }

  const weighRaw = Number(body.weigh ?? 0);
  const weigh = Number.isFinite(weighRaw) ? Math.trunc(weighRaw) : 0;

  const status = body.status === 0 || body.status === false || body.status === '0' ? 0 : 1;

  return { name, departmentId, weigh, status };
}

/** 同一项目内名称唯一（忽略大小写与首尾空格）。selfId 用于编辑时排除自己。 */
export function hasDuplicatePositionName(
  existing: ReadonlyArray<{ id: number; name: string }>,
  name: string,
  selfId?: number,
): boolean {
  const target = name.trim().toLowerCase();
  if (!target) return false;
  return existing.some(
    (row) => Number(row.id) !== Number(selfId ?? 0) && row.name.trim().toLowerCase() === target,
  );
}

/** 项目必须存在且在范围内：读要它、写也要它，所以单独抽一个入口。 */
export async function assertPositionDepartment(
  scope: DepartmentScope,
  departmentId: number,
): Promise<void> {
  if (!Number.isInteger(departmentId) || departmentId <= 0) {
    throw new ApiError('请选择所属项目');
  }
  if (!isDepartmentVisible(scope, departmentId)) {
    throw new ApiError('只能维护本项目及下级项目的职位');
  }
  const row = await getDepartmentRow(departmentId);
  if (!row) throw new ApiError('项目不存在');
}

/** 同项目内同名检查。数据库还有唯一键兜底，这条是为了给出可读提示。 */
export async function assertUniquePositionName(
  departmentId: number,
  name: string,
  selfId?: number,
): Promise<void> {
  const pool = getPool();
  const [rows] = await pool.query<Array<{ id: number; name: string } & RowDataPacket>>(
    'SELECT `id`,`name` FROM `position` WHERE `department_id` = ?',
    [departmentId],
  );
  if (hasDuplicatePositionName(rows, name, selfId)) throw new ApiError('同一项目下已有同名职位');
}

export async function getPositionRow(id: number): Promise<PositionDbRow | undefined> {
  const pool = getPool();
  const [rows] = await pool.query<PositionDbRow[]>(
    'SELECT `id`,`department_id`,`name`,`weigh`,`status`,`create_time`,`update_time` FROM `position` WHERE `id` = ? LIMIT 1',
    [id],
  );
  return rows[0];
}

function toItem(row: PositionDbRow): PositionItem {
  return {
    id: row.id,
    departmentId: Number(row.department_id),
    name: row.name,
    weigh: Number(row.weigh ?? 0),
    status: Number(row.status ?? 1),
    createTime: Number(row.create_time ?? 0),
    updateTime: Number(row.update_time ?? 0),
  };
}

/** 每个部门的直属职位数。一次 GROUP BY，避免左边树 N+1。 */
async function getPositionCounts(
  visibleIds: number[] | null,
): Promise<Map<number, number>> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (visibleIds !== null) {
    if (visibleIds.length === 0) return new Map();
    where.push('`department_id` IN (?)');
    params.push(visibleIds);
  }
  const pool = getPool();
  const [rows] = await pool.query<Array<{ department_id: number; total: number } & RowDataPacket>>(
    `SELECT \`department_id\`, COUNT(*) AS \`total\` FROM \`position\`
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY \`department_id\``,
    params,
  );
  return new Map(rows.map((row) => [Number(row.department_id), Number(row.total)]));
}

/** 左侧树的数据：可见部门 + 祖先节点 + 直属职位数。 */
export async function listPositionDepartments(
  scope: DepartmentScope,
): Promise<PositionDepartmentOption[]> {
  const pool = getPool();
  const [rows] = await pool.query<
    Array<PositionDepartmentRow & RowDataPacket>
  >(
    'SELECT `id`,`pid`,`name`,`weigh`,`status` FROM `department` ORDER BY `weigh` DESC, `id` ASC',
  );

  const visible = collectVisibleDepartmentRows(rows, scope.departmentIds);
  const inScopeIds = visible.filter((row) => row.inScope).map((row) => row.id);
  const counts = await getPositionCounts(scope.departmentIds === null ? null : inScopeIds);

  return visible.map((row) => ({
    id: row.id,
    pid: row.pid,
    name: row.name,
    weigh: Number(row.weigh ?? 0),
    status: Number(row.status ?? 1),
    inScope: row.inScope,
    positionCount: counts.get(Number(row.id)) ?? 0,
  }));
}

/** 某个部门下的职位列表（按权重倒序）。 */
export async function listPositions(
  scope: DepartmentScope,
  departmentId: number,
): Promise<PositionItem[]> {
  await assertPositionDepartment(scope, departmentId);
  const pool = getPool();
  const [rows] = await pool.query<PositionDbRow[]>(
    'SELECT `id`,`department_id`,`name`,`weigh`,`status`,`create_time`,`update_time` FROM `position` WHERE `department_id` = ? ORDER BY `weigh` DESC, `id` ASC',
    [departmentId],
  );
  return rows.map(toItem);
}

/**
 * 解析 `departmentIds=1,2,3` 这类批量参数。纯函数，方便单测。
 *
 * 容错是刻意的：前端 join 出来的串里可能带空格、重复、空段；非法值直接丢掉，
 * 而不是整个请求报错 —— 下拉拉不到顶多是「选不了职位」，不值得让用户看到红字。
 * 上限 50 只是防滥用（一个人不会有几十个项目），超出的部分丢掉。
 */
export function parseDepartmentIds(raw: unknown): number[] {
  const text = Array.isArray(raw) ? raw.join(',') : typeof raw === 'string' ? raw : '';
  const ids = text
    .split(',')
    .map((piece) => Number(piece.trim()))
    .filter((id) => Number.isInteger(id) && id > 0);
  return [...new Set(ids)].slice(0, 50);
}

/**
 * 批量取多个项目下的**启用**职位：用户表单的职位下拉用。
 *
 * 与管理页的 `listPositions` 有两处不同：
 *   1. 一次拿多个项目（用户可以有多个项目），前端才能按项目分组渲染；
 *   2. 只要 status=1。停用职位不该再被安排给新的人 —— 历史资料里已经写着
 *      停用职位的，由前端拿当前文本兜底显示，不依赖这里返回。
 */
export async function listEnabledPositionsForDepartments(
  scope: DepartmentScope,
  departmentIds: number[],
): Promise<PositionItem[]> {
  const ids = [...new Set(departmentIds)].filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return [];
  // 逐个校验「存在 + 在范围内」，越界一次就整单拒绝，避免有人拿 id 试探别人的项目。
  for (const id of ids) await assertPositionDepartment(scope, id);
  const pool = getPool();
  const [rows] = await pool.query<PositionDbRow[]>(
    'SELECT `id`,`department_id`,`name`,`weigh`,`status`,`create_time`,`update_time` FROM `position` WHERE `department_id` IN (?) AND `status` = 1 ORDER BY `weigh` DESC, `id` ASC',
    [ids],
  );
  return rows.map(toItem);
}

export async function createPosition(input: PositionInput): Promise<number> {
  await assertUniquePositionName(input.departmentId, input.name);
  const pool = getPool();
  const ts = Math.floor(Date.now() / 1000);
  const [result] = await pool.query<ResultSetHeader>(
    'INSERT INTO `position` (`department_id`,`name`,`weigh`,`status`,`create_time`,`update_time`) VALUES (?,?,?,?,?,?)',
    [input.departmentId, input.name, input.weigh, input.status, ts, ts],
  );
  if (!result.insertId) throw new ApiError('创建职位失败');
  return result.insertId;
}

export async function updatePosition(id: number, input: PositionInput): Promise<void> {
  await assertUniquePositionName(input.departmentId, input.name, id);
  const pool = getPool();
  await pool.query(
    'UPDATE `position` SET `department_id`=?,`name`=?,`weigh`=?,`status`=?,`update_time`=? WHERE `id`=?',
    [input.departmentId, input.name, input.weigh, input.status, Math.floor(Date.now() / 1000), id],
  );
}

export async function deletePosition(id: number): Promise<void> {
  const pool = getPool();
  await pool.query('DELETE FROM `position` WHERE `id` = ?', [id]);
}
