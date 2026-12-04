/**
 * 批量调整某人若干天的考勤时长 / 加班时长。
 *
 * 和单日接口同一套口径：只存人工填的两个数字，打卡时刻不动（状态、工时构成
 * 仍按打卡展示）；传 null 表示回到自动计算。整批一个事务，有一条不合法就整批
 * 不写，避免日历上出现「改了一半」。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ok } from '../../../utils/http';
import { saveAttendanceManualBatch } from '../../../utils/auth/attendance-service';

export default defineAdminHandler(
  { node: 'business/attendance/batch', log: '批量调整考勤时长' },
  async (event) => {
    const body = (await readBody(event)) as
      | { userId?: unknown; items?: unknown }
      | undefined;

    const userId = Number(body?.userId ?? 0);
    const saved = await saveAttendanceManualBatch(userId, body?.items);
    return ok({ userId, saved, count: saved.length });
  },
);
