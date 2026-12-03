/**
 * 批量保存工资（考勤工资 / 实际工资）。
 *
 * 按岗位批量填、逐人改，最后都是同一件事：提交「谁 → 多少钱」的列表。
 * 只写传上来的字段，另一列原样保留。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import {
  normalizeWageField,
  saveSalaryWages,
} from '../../../utils/auth/salary-service';

export default defineAdminHandler(
  { node: 'business/salary/edit', log: '保存工资设置' },
  async (event, context) => {
    const body = (await readBody(event)) as
      | { field?: unknown; items?: unknown }
      | undefined;
    const field = normalizeWageField(body?.field);
    return ok(await saveSalaryWages(context, field, body?.items));
  },
);
