/**
 * 标记 / 取消标记某个项目某几个月的工资发放。
 *
 * `paid = false` = 删掉记录（未发放就是没有记录），所以一次请求可以同时
 * 处理「标记发放」和「撤销标记」两件事。项目 id 来自前端，落库前先过范围校验。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import {
  assertDepartmentScopeAllows,
  resolveDepartmentScope,
} from '../../../utils/auth/department-scope';
import { normalizePayoutDepartment, setSalaryPayout } from '../../../utils/auth/salary-payout';

export default defineAdminHandler(
  { node: 'business/salary/edit', log: '标记工资发放' },
  async (event, context) => {
    const body = (await readBody(event)) as
      | { departmentId?: unknown; months?: unknown; paid?: unknown }
      | undefined;

    const departmentId = normalizePayoutDepartment(body?.departmentId);
    if (departmentId > 0) {
      assertDepartmentScopeAllows(await resolveDepartmentScope(context), departmentId);
    }

    return ok(await setSalaryPayout(context, departmentId, body?.months, body?.paid));
  },
);
