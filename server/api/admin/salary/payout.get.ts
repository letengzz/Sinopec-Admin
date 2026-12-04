/**
 * 工资发放月份列表：最近 12 个月 + 该项目历史上标记过的月份。
 *
 * 发放按项目隔离，所以必须带 `departmentId`；没带就按 0 处理（只会看到一份
 * 未发放列表）。只读接口，走 `business/salary/index`；标记发放才要求 edit。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import {
  assertDepartmentScopeAllows,
  resolveDepartmentScope,
} from '../../../utils/auth/department-scope';
import { listSalaryPayouts, normalizePayoutDepartment } from '../../../utils/auth/salary-payout';

export default defineAdminHandler('business/salary/index', async (event, context) => {
  const departmentId = normalizePayoutDepartment(getQuery(event).departmentId);
  // 项目 id 来自前端：越权的项目直接拒，不能只靠下拉「只列可见项」。
  if (departmentId > 0) {
    assertDepartmentScopeAllows(await resolveDepartmentScope(context), departmentId);
  }
  const list = await listSalaryPayouts(departmentId);
  return ok({ list });
});
