/**
 * 分配角色（只改 user_role，不动账号其它字段）。
 *
 * 独立节点 `system/user/assignRole`：权限树里可以和「编辑」分开勾，
 * 只给这个节点的人也能改角色；服务端仍会校验「目标可操作 + 角色可分配」。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { assignUserRoles } from '../../../utils/auth/user-service';

export default defineAdminHandler('system/user/assignRole', async (event, context) => {
  const body = (await readBody(event)) as { id?: unknown; roles?: unknown } | undefined;
  const id = Number(body?.id);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('缺少账号 id');

  const roles = [
    ...new Set(
      (Array.isArray(body?.roles) ? body.roles : [])
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item > 0),
    ),
  ];
  // 空数组交给 service 报「至少需要一个角色」：文案只维护一份。
  await assignUserRoles(context, id, roles);
  return ok({ id });
});
