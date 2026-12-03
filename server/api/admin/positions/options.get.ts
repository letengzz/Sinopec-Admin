/**
 * 用户表单的职位下拉：一次取多个项目下的启用职位，前端按项目分组。
 *
 * 权限挂 `system/user/index` 而不是 `system/position/index` —— 能管账号的人
 * 不一定有职位管理的节点，复用 `/api/admin/positions/list` 会 401，下拉就是空的
 * （考勤、工资页的项目下拉踩过同一个坑）。可见范围仍由服务端推导。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { resolveDepartmentScope } from '../../../utils/auth/department-scope';
import {
  listEnabledPositionsForDepartments,
  parseDepartmentIds,
} from '../../../utils/auth/position-service';

export default defineAdminHandler('system/user/index', async (event, context) => {
  const query = getQuery(event);
  // 兼容单项目（departmentId）与多项目（departmentIds）两种传法。
  const ids = parseDepartmentIds(query.departmentIds ?? query.departmentId);
  if (ids.length === 0) return { list: [], total: 0 };
  const scope = await resolveDepartmentScope(context);
  const list = await listEnabledPositionsForDepartments(scope, ids);
  return { list, total: list.length };
});
