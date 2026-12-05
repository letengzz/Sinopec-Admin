/**
 * 导出考勤（填进上传的考勤表模板）。
 *
 * 入参只有「哪个月、哪些人、当前设置」，工时由服务端按同一套判定函数重算 ——
 * 前端不算数，免得「日历上是 9 小时、导出的表里是 8.5」。
 *
 * 返回 base64 而不是二进制流：管理端所有接口共用同一个 `{ code, msg, data }` 信封。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { buildAttendanceExport } from '../../../utils/auth/attendance-template';

export default defineAdminHandler(
  // 导出是实打实的数据外带：谁在什么时候导了哪几个月必须能查，响应体本身不重复入库。
  { node: 'business/attendance/export', log: '导出考勤表', logResponse: false },
  async (event) => {
    const body = (await readBody(event)) as
      | {
          templateId?: unknown;
          months?: unknown;
          projectId?: unknown;
          userOrder?: unknown;
          userOrders?: unknown;
          settings?: unknown;
          pageSize?: unknown;
        }
      | undefined;

    return ok(
      await buildAttendanceExport({
        templateId: Number(body?.templateId ?? 0),
        months: Array.isArray(body?.months) ? body.months.map(String) : [],
        projectId: Number(body?.projectId ?? 0),
        userOrder: Array.isArray(body?.userOrder) ? body.userOrder.map(Number) : [],
        userOrders: body?.userOrders,
        settings: body?.settings,
        pageSize: Number(body?.pageSize ?? 0) || 0,
      }),
    );
  },
);
