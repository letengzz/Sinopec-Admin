/**
 * 职位管理左侧树的数据：可见项目 + 祖先项目 + 直属职位数。
 *
 * 不复用 `/api/admin/departments/list`：那个接口挂的是 `system/department/index`，
 * 项目管理员往往没有（他们只有职位/考勤这类业务节点），一调就 401。
 * 这里改用职位自己的查看节点，可见范围仍由服务端推导。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { resolveDepartmentScope } from '../../../utils/auth/department-scope';
import { listPositionDepartments } from '../../../utils/auth/position-service';

export default defineAdminHandler('system/position/index', async (_event, context) => {
  const scope = await resolveDepartmentScope(context);
  const list = await listPositionDepartments(scope);
  return { list, total: list.length };
});
