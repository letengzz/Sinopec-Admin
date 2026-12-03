/**
 * 工资设置弹窗的人员名单（考勤工资 / 实际工资共用）。
 *
 * 走 `business/salary/index`：只读列表的人也能打开弹窗看看现在的标准，
 * 真正保存时才要求 `business/salary/edit`。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { listSalaryWages, normalizeSalaryQuery } from '../../../utils/auth/salary-service';

export default defineAdminHandler('business/salary/index', async (event, context) => {
  const query = normalizeSalaryQuery(getQuery(event));
  const list = await listSalaryWages(context, query);
  return ok({ list, total: list.length });
});
