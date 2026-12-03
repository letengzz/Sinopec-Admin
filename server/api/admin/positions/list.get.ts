/** 某个项目下的职位列表。`departmentId` 必填，且必须落在自己的可见范围内。 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { resolveDepartmentScope } from '../../../utils/auth/department-scope';
import { listPositions } from '../../../utils/auth/position-service';
import { ApiError } from '../../../utils/http';

export default defineAdminHandler('system/position/index', async (event, context) => {
  const departmentId = Number(getQuery(event).departmentId);
  if (!Number.isInteger(departmentId) || departmentId <= 0) throw new ApiError('缺少项目参数');
  const scope = await resolveDepartmentScope(context);
  const list = await listPositions(scope, departmentId);
  return { list, total: list.length };
});
