/**
 * 工资列表。
 *
 * 只读接口，不写操作日志（翻页会把它淹掉）；导出走 `export.get.ts`，那条单独留痕。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { listSalaries, normalizeSalaryQuery } from '../../../utils/auth/salary-service';

export default defineAdminHandler('business/salary/index', async (event, context) => {
  return listSalaries(context, normalizeSalaryQuery(getQuery(event)));
});
