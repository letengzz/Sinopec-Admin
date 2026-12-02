/**
 * 工资页的项目筛选下拉。
 *
 * 与考勤页同理：项目管理员只有 `business/salary/index`，没有 `system/department/index`，
 * 复用部门管理接口会 401，筛选里就一个项目都选不到。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { listDepartments } from '../../../utils/auth/department-service';
import { resolveDepartmentScope } from '../../../utils/auth/department-scope';

export default defineAdminHandler('business/salary/index', async (_event, context) => {
  const scope = await resolveDepartmentScope(context);
  const list = await listDepartments(scope);
  return { list, total: list.length };
});
