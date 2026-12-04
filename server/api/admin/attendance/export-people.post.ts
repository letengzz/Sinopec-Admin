/**
 * 导出前置：这次会导出哪些人（供「调整人员顺序」列名单）。
 *
 * 名单必须由服务端给：导出时的月份 + 项目过滤、去重都在服务端算，
 * 前端自己拿当前页面的人凑一份，会和最终表里的人数对不上。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { listAttendanceExportPeople } from '../../../utils/auth/attendance-template';

export default defineAdminHandler('business/attendance/export', async (event) => {
  const body = (await readBody(event)) as
    | {
        months?: unknown;
        projectId?: unknown;
      }
    | undefined;

  const people = await listAttendanceExportPeople({
    months: Array.isArray(body?.months) ? body.months.map(String) : [],
    projectId: Number(body?.projectId ?? 0),
  });

  return ok({ people });
});
