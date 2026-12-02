/**
 * 考勤页的项目下拉。
 *
 * 只要求考勤自己的节点：项目管理员没有 `system/department/index`，
 * 直接复用部门管理接口会 401，下拉就空了。可见范围照旧由服务端推导。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { listDepartments } from '../../../utils/auth/department-service';
import { resolveDepartmentScope } from '../../../utils/auth/department-scope';

export default defineAdminHandler('business/attendance/index', async (_event, context) => {
  const scope = await resolveDepartmentScope(context);
  const list = await listDepartments(scope);
  return { list, total: list.length };
});
