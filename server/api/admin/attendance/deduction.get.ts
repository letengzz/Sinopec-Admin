/**
 * 某人的离职扣除输入：离职日期、扣除金额、两个日工资、全部打卡记录。
 *
 * 打卡记录一次取全量而**不是**只取当前月：扣除是从最后一次考勤往前吃的，
 * 最后一天扣不完的那一截要落到上个月，只给本月数据页面就算不出来。
 *
 * 换算规则（金额 → 工时、按 0.5 小时、从后往前分摊）留在前端同一套纯函数里，
 * 因为它依赖设置里的标准日工时，改设置要立刻反映到日历上。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError } from '../../../utils/http';
import { loadAttendanceDeduction } from '../../../utils/auth/attendance-deduction';

export default defineAdminHandler('business/attendance/index', async (event) => {
  const query = getQuery(event);
  const userId = Number(query.userId ?? 0);
  if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');

  return loadAttendanceDeduction(userId);
});
