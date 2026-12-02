/**
 * 考勤页 / 工资页的项目、人员下拉数据。
 *
 * 为什么不复用 `system/department/index`、`system/user/index` 两个接口：
 * 它们挂在「系统管理」的节点上，项目管理员通常只被授了业务节点（考勤、工资），
 * 一问就是 401 —— 项目下拉和人员列表会同时变空，页面看着像坏了。
 * 这里只认业务自己的节点（在接口层声明），**可见范围仍由 department-scope 在服务端推导**：
 * 开的是接口，不是数据。
 *
 * 范围口径与账号管理页保持一致：
 *   · 超管：全库；
 *   · 其他：本部门 + 所有子部门，外加"自己"（部门被调走或没分配时也不该从列表里消失）；
 *   · 人员归属同时看主项目（`user.department_id`）和附加项目（`user_department`），
 *     否则"主项目在 A、另外挂了 B"的人在 B 的项目下会凭空消失。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { getPool } from '../../database/pool';
import { resolveDepartmentScope, type DepartmentScope } from './department-scope';
import type { AdminContext } from './rbac';

export interface AttendanceMemberOption {
  id: number;
  nickname: string;
  /** 主项目在前，附加项目接在后面；前端按"上溯到顶级项目"归组 */
  departmentIds: number[];
}

/** 拼在 `WHERE u.status='enable'` 后面的可见条件；null = 不限（超管）。 */
export interface MemberScopeFilter {
  clause: string;
  params: unknown[];
}

/**
 * 可见人员条件（纯函数，单测直接跑）。
 *
 * 三种情况：超管不限；没有部门只剩自己；有部门则「主项目在范围内 / 附加项目落在范围内 / 本人」。
 * 只按主项目判会漏掉多项目的人，只按附加表判又会漏掉只填了主项目的老数据，所以两边都要。
 */
export function memberScopeFilter(scope: DepartmentScope): MemberScopeFilter | null {
  if (scope.departmentIds === null) return null;
  if (scope.departmentIds.length === 0) {
    return { clause: 'AND u.`id` = ?', params: [scope.selfId] };
  }
  return {
    clause:
      'AND (u.`department_id` IN (?) ' +
      'OR u.`id` IN (SELECT `user_id` FROM `user_department` WHERE `department_id` IN (?)) ' +
      'OR u.`id` = ?)',
    params: [scope.departmentIds, scope.departmentIds, scope.selfId],
  };
}

interface MemberRow extends RowDataPacket {
  id: number;
  nickname: string;
  department_id: number;
  project_ids: string | null;
}

/** 启用状态的账号；可见范围见文件头。 */
export async function listAttendanceMembers(
  context: AdminContext,
): Promise<AttendanceMemberOption[]> {
  const scope = await resolveDepartmentScope(context);
  const filter = memberScopeFilter(scope);

  const pool = getPool();
  const [rows] = await pool.query<MemberRow[]>(
    `SELECT u.\`id\`,u.\`nickname\`,u.\`department_id\`,
            (SELECT GROUP_CONCAT(ud.\`department_id\` ORDER BY ud.\`department_id\`)
               FROM \`user_department\` ud WHERE ud.\`user_id\` = u.\`id\`) AS \`project_ids\`
       FROM \`user\` u
      WHERE u.\`status\` = 'enable' ${filter?.clause ?? ''}
      ORDER BY u.\`id\` ASC`,
    filter?.params ?? [],
  );

  return rows.map((row) => {
    const primary = Number(row.department_id ?? 0);
    const extra = String(row.project_ids ?? '')
      .split(',')
      .map((value) => Number(value))
      .filter((id) => Number.isInteger(id) && id > 0);
    return {
      id: Number(row.id),
      nickname: String(row.nickname ?? ''),
      departmentIds: [...new Set([primary, ...extra])].filter((id) => id > 0),
    };
  });
}
