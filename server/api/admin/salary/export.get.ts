/**
 * 导出工资表。
 *
 * 和账号导出同一个套路：筛选条件与列表完全一致，返回 base64 走统一信封。
 * 工资是敏感数据，所以这条 GET **单独开日志**（`logGet`），响应体不入库
 * （`logResponse: false`）—— 否则一份工资表会被原样写进操作日志里。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import {
  buildSalaryExportFile,
  listSalariesForExport,
  normalizeSalaryQuery,
} from '../../../utils/auth/salary-service';
import { formatSeconds, timestampedFileName } from '../../../utils/auth/user-import';

export default defineAdminHandler(
  { node: 'business/salary/index', log: 'auth.salary.exportLog', logGet: true, logResponse: false },
  async (event, context) => {
    const query = normalizeSalaryQuery(getQuery(event));
    const { rows, total, truncated } = await listSalariesForExport(context, query);
    // 空表也生成一个只剩表头的文件没有意义，直接说清楚为什么点不动。
    if (rows.length === 0) throw new ApiError('没有符合当前筛选条件的工资数据可导出');

    return ok({
      fileName: timestampedFileName(`工资表-${query.month}`),
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: buildSalaryExportFile(rows, {
        operator: context.admin.username,
        exportedAt: formatSeconds(Math.floor(Date.now() / 1000)),
        traceId: event.context.traceId ?? '-',
        month: query.month,
      }).toString('base64'),
      total,
      truncated,
    });
  },
);
