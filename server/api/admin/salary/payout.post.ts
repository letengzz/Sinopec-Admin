/**
 * 标记 / 取消标记某几个月的工资发放。
 *
 * `paid = false` = 删掉记录（未发放就是没有记录），所以一次请求可以同时
 * 处理「标记发放」和「撤销标记」两件事。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { setSalaryPayout } from '../../../utils/auth/salary-payout';

export default defineAdminHandler(
  { node: 'business/salary/edit', log: '标记工资发放' },
  async (event, context) => {
    const body = (await readBody(event)) as
      | { months?: unknown; paid?: unknown }
      | undefined;
    return ok(await setSalaryPayout(context, body?.months, body?.paid));
  },
);
