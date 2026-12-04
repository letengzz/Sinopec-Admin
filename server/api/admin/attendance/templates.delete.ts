/** 删除考勤导出模板。删除后导出弹窗里就选不到它了。 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { deleteAttendanceTemplate } from '../../../utils/auth/attendance-template';

export default defineAdminHandler(
  { node: 'business/attendance/settings', log: '删除考勤导出模板' },
  async (event) => {
    const query = getQuery(event);
    const id = Number(query.id ?? 0);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError('模板不存在');

    await deleteAttendanceTemplate(id);
    return ok({ id });
  },
);
