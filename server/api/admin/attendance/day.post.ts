/**
 * 手动调整某人某天的考勤时长 / 加班时长。
 *
 * 只存人工填的两个数字，打卡时刻仍是事实数据不动：所以「工时构成」「打卡记录」
 * 继续按打卡明细展示，和手动值不一致时页面会标出来。传 null 表示回到自动计算。
 * 重新导入考勤报表会整月覆盖这批人的行，手动值随之清空。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { saveAttendanceManual } from '../../../utils/auth/attendance-service';

export default defineAdminHandler(
  { node: 'business/attendance/edit', log: '调整考勤时长' },
  async (event) => {
    const body = (await readBody(event)) as
      | { userId?: unknown; workDate?: unknown; hours?: unknown; overtime?: unknown }
      | undefined;

    const userId = Number(body?.userId ?? 0);
    const workDate = typeof body?.workDate === 'string' ? body.workDate.trim() : '';
    if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) throw new ApiError('考勤日期格式不正确');

    const saved = await saveAttendanceManual(userId, workDate, body?.hours, body?.overtime);
    return ok({ userId, workDate, ...saved });
  },
);
