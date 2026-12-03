/** 新增职位。所属项目必须在自己的可见范围内（只能维护本项目及下级项目）。 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { resolveDepartmentScope } from '../../../utils/auth/department-scope';
import {
  assertPositionDepartment,
  createPosition,
  normalizePositionInput,
} from '../../../utils/auth/position-service';
import { ok } from '../../../utils/http';

export default defineAdminHandler('system/position/add', async (event, context) => {
  const input = normalizePositionInput(await readBody(event));
  await assertPositionDepartment(await resolveDepartmentScope(context), input.departmentId);
  const id = await createPosition(input);
  return ok({ id });
});
