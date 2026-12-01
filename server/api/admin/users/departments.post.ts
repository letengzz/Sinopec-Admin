/**
 * 分配项目（只改 user_department + 主项目 department_id）。
 *
 * 独立节点 `system/user/assignDept`：可以和「编辑」分开授权。
 * 空数组表示「未分配」，是否允许由 service 按当前数据范围判定（非超管不能把人调到范围外）。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { assignUserDepartments } from '../../../utils/auth/user-service';

export default defineAdminHandler('system/user/assignDept', async (event, context) => {
  const body = (await readBody(event)) as { id?: unknown; departmentIds?: unknown } | undefined;
  const id = Number(body?.id);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('缺少账号 id');

  const departmentIds = [
    ...new Set(
      (Array.isArray(body?.departmentIds) ? body.departmentIds : [])
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item > 0),
    ),
  ];
  await assignUserDepartments(context, id, departmentIds);
  return ok({ id });
});
