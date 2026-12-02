/**
 * 考勤页的人员下拉：登录人可见范围内、启用状态的账号（带所属项目，前端按项目归组）。
 *
 * 和项目下拉同因：账号列表接口要求 `system/user/index`，项目管理员没有这个节点，
 * 人员下拉就永远是空的。这里只要考勤节点，范围仍按本部门 + 子部门推导。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { listAttendanceMembers } from '../../../utils/auth/attendance-options';

export default defineAdminHandler('business/attendance/index', async (_event, context) => {
  const list = await listAttendanceMembers(context);
  return { list, total: list.length };
});
