/**
 * 考勤导出模板列表。
 *
 * 只回元信息，不回文件本身：导出时由服务端按 id 取原件，避免把几 MB 的
 * base64 塞进设置弹窗。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { listAttendanceTemplates } from '../../../utils/auth/attendance-template';

export default defineAdminHandler('business/attendance/index', async () => {
  const list = await listAttendanceTemplates();
  return ok({ list });
});
