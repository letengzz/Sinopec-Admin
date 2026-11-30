/**
 * 某人某月的打卡记录（日历数据源）。
 *
 * 只回原始打卡时刻，状态由前端按当前设置实时判定 —— 设置改了不用重导报表。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError } from '../../../utils/http';
import { listAttendanceMonth } from '../../../utils/auth/attendance-service';

export default defineAdminHandler('business/attendance/index', async (event) => {
  const query = getQuery(event);
  const userId = Number(query.userId ?? 0);
  const month = typeof query.month === 'string' ? query.month.trim() : '';

  if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new ApiError('月份格式不正确');

  const days = await listAttendanceMonth(userId, month);
  return { userId, month, days };
});
