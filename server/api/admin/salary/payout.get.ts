/**
 * 工资发放月份列表：最近 12 个月 + 历史标记过的月份。
 *
 * 只读接口，走 `business/salary/index`；标记发放才要求 edit。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { listSalaryPayouts } from '../../../utils/auth/salary-payout';

export default defineAdminHandler('business/salary/index', async () => {
  const list = await listSalaryPayouts();
  return ok({ list });
});
