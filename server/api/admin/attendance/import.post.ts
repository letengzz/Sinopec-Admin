/**
 * 导入钉钉考勤报表（xlsx）。
 *
 * 只接收文件，不带任何业务参数：解析、匹配账号、写库全在服务端做。
 * 前端拿到的是「导了多少人 / 多少天 / 哪些人没匹配上」的结论，
 * 不能反过来决定写谁的数据。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import {
  importDingTalkAttendance,
  MAX_ATTENDANCE_IMPORT_BYTES,
} from '../../../utils/auth/attendance-service';

export default defineAdminHandler(
  { node: 'business/attendance/import', log: '导入钉钉考勤' },
  async (event) => {
    const parts = await readMultipartFormData(event);
    const file = parts?.find((item) => item.name === 'file' && item.filename);
    if (!file) throw new ApiError('请选择要导入的钉钉考勤文件');

    const fileName = file.filename ?? '';
    if (!/\.(xlsx|xls)$/i.test(fileName)) throw new ApiError('只支持 xls、xlsx 格式');
    if (file.data.length === 0) throw new ApiError('文件内容为空');
    if (file.data.length > MAX_ATTENDANCE_IMPORT_BYTES) {
      throw new ApiError(
        `文件不能超过 ${Math.round(MAX_ATTENDANCE_IMPORT_BYTES / 1024 / 1024)}MB`,
      );
    }

    return ok(await importDingTalkAttendance(file.data, fileName));
  },
);
