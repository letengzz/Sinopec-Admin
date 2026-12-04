/**
 * 保存某人的扣除金额。
 *
 * 只存一笔金额：折算成工时、落到哪几天，都由页面按当前设置实时算。
 * 传 null / 空串 = 撤销这笔扣除。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { saveAttendanceDeduction } from '../../../utils/auth/attendance-deduction';

export default defineAdminHandler(
  { node: 'business/attendance/deduct', log: '保存离职扣除' },
  async (event, context) => {
    const body = (await readBody(event)) as { userId?: unknown; amount?: unknown } | undefined;

    const userId = Number(body?.userId ?? 0);
    if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');

    const saved = await saveAttendanceDeduction(context, userId, body?.amount);
    return ok({ userId, ...saved });
  },
);
