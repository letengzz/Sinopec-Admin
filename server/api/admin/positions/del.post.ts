/**
 * 删除职位。
 *
 * 没有「有下级 / 有成员」这类删前检查：职位无子节点，账号上的「职位」
 * 是一段自由文本，删字典项不会动到任何人的资料。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { resolveDepartmentScope } from '../../../utils/auth/department-scope';
import {
  assertPositionDepartment,
  deletePosition,
  getPositionRow,
} from '../../../utils/auth/position-service';
import { ApiError, ok } from '../../../utils/http';

export default defineAdminHandler('system/position/del', async (event, context) => {
  const body = await readBody<{ id?: unknown }>(event);
  const id = Number(body?.id);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('缺少职位 id');

  const existing = await getPositionRow(id);
  if (!existing) throw new ApiError('职位不存在');

  await assertPositionDepartment(await resolveDepartmentScope(context), Number(existing.department_id));
  await deletePosition(id);
  return ok({ id });
});
