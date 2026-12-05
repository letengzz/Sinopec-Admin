/**
 * 工资导出模板列表。
 *
 * 只回元信息，不回文件本身：导出时由服务端按 id 取原件，避免把几 MB 的
 * base64 塞进设置弹窗。
 *
 * 模板按项目区分：带 `departmentId` 就只回「这个项目的 + 通用模板」，
 * 不带（全部项目视图）回全部，由前端按项目名区分。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { listSalaryTemplates } from '../../../utils/auth/salary-template';

export default defineAdminHandler('business/salary/index', async (event) => {
  const departmentId = Math.round(Number(getQuery(event).departmentId ?? 0)) || 0;
  const list = await listSalaryTemplates(departmentId);
  return ok({ list });
});
