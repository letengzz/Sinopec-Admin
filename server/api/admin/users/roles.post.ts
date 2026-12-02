/**
 * 分配角色（只改 user_role，不动账号其它字段）。
 *
 * 独立节点 `system/user/assignRole`：权限树里可以和「编辑」分开勾，
 * 只给这个节点的人也能改角色；服务端仍会校验「目标可操作 + 角色可分配」。
 *
 * 两种入参：
 *   · `{ id, roles }`         单条分配，沿用原有语义；
 *   · `{ ids, roles, mode }`  批量修改，`mode=append` 追加、`replace` 覆盖。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import {
  assignUserRoles,
  assignUserRolesToMany,
  normalizeUserIds,
} from '../../../utils/auth/user-service';

/** 角色 id：去重、去非法值。空数组交给 service 报「至少需要一个角色」，文案只维护一份。 */
function readRoleIds(raw: unknown): number[] {
  return [
    ...new Set(
      (Array.isArray(raw) ? raw : [])
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item > 0),
    ),
  ];
}

export default defineAdminHandler('system/user/assignRole', async (event, context) => {
  const body = (await readBody(event)) as
    | { id?: unknown; ids?: unknown; roles?: unknown; mode?: unknown }
    | undefined;
  const roles = readRoleIds(body?.roles);
  const mode = body?.mode === 'append' ? 'append' : 'replace';

  // 没有 ids 就是单条：老调用方（行内「分配角色」）不需要改。
  if (body?.ids === undefined) {
    const id = Number(body?.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError('缺少账号 id');
    await assignUserRoles(context, id, roles);
    return ok({ id });
  }

  const ids = normalizeUserIds(body.ids);
  const updated = await assignUserRolesToMany(context, ids, roles, mode);
  return ok({ updated });
});
