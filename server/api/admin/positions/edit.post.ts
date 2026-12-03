/** 编辑职位。换项目时，原项目与新项目都要在范围内。 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { resolveDepartmentScope } from '../../../utils/auth/department-scope';
import {
  assertPositionDepartment,
  getPositionRow,
  normalizePositionInput,
  updatePosition,
} from '../../../utils/auth/position-service';
import { ApiError, ok } from '../../../utils/http';

export default defineAdminHandler('system/position/edit', async (event, context) => {
  const body = await readBody<{ id?: unknown }>(event);
  const id = Number(body?.id);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('缺少职位 id');

  const existing = await getPositionRow(id);
  if (!existing) throw new ApiError('职位不存在');

  const input = normalizePositionInput(body);
  const scope = await resolveDepartmentScope(context);
  await assertPositionDepartment(scope, Number(existing.department_id));
  if (input.departmentId !== Number(existing.department_id)) {
    await assertPositionDepartment(scope, input.departmentId);
  }

  await updatePosition(id, input);
  return ok({ id });
});
