/**
 * 保存某人的离职日期与扣除金额。
 *
 * 两个字段一起提交：离职日期决定「从哪一天往前扣」，金额决定「扣多少」，
 * 分两次请求只会出现「日期改了金额没改」这种算一半的中间状态。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { saveAttendanceDeduction } from '../../../utils/auth/attendance-deduction';

export default defineAdminHandler(
  { node: 'business/attendance/edit', log: '保存离职扣除' },
  async (event, context) => {
    const body = (await readBody(event)) as
      | { userId?: unknown; resignDate?: unknown; amount?: unknown }
      | undefined;

    const userId = Number(body?.userId ?? 0);
    if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');

    const saved = await saveAttendanceDeduction(context, userId, body?.resignDate, body?.amount);
    return ok({ userId, ...saved });
  },
);
