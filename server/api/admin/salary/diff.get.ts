/**
 * 最终差价：未发薪的离职员工，各未发月份的差价与总计。
 *
 * 只读接口，走 `business/salary/index` —— 它只是把列表里那一列按人、按月加起来，
 * 不额外暴露任何字段；能看工资表的人就能看这张汇总。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { normalizeSalaryQuery } from '../../../utils/auth/salary-service';
import { listSalaryDiffs } from '../../../utils/auth/salary-diff';

export default defineAdminHandler('business/salary/index', async (event, context) => {
  const result = await listSalaryDiffs(context, normalizeSalaryQuery(getQuery(event)));
  return ok(result);
});
