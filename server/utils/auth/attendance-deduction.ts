/**
 * 离职扣除：读「谁离职了、扣多少钱、日工资多少」，以及把这几项写回账号表。
 *
 * 为什么折算不在这里做：日工资 → 工时的换算要用设置里的标准日工时，而设置是
 * 页面级偏好（可能今天改成 8 小时、明天调成 7.5）。服务端只存事实（离职日期、
 * 金额、两个日工资、每天的打卡），折算与分摊由页面用同一套纯函数实时算 ——
 * 这样改设置日历立刻跟着变，也不会把一份算好的结果写死在库里。
 *
 * 金额与日工资都放在 `user` 表：考勤工资 / 实际工资本来就在那儿，离职扣除是它们的
 * 直接衍生，另建一张表只会多一处要对齐的真相。
 */
import type { RowDataPacket } from 'mysql2/promise';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import { listAttendanceDays, type AttendanceDay } from './attendance-service';
import { primaryDepartmentSql } from './user-department';
import { assertUsersInScope, normalizeResignDate, toSalaryAmount } from './user-service';
import { nowSeconds } from './token';
import type { AdminContext } from './rbac';

/** 离职扣除的输入：离职日期 + 两个日工资 + 扣款金额 + 全部打卡记录。 */
export interface AttendanceDeductionSource {
  userId: number;
  /** 离职日期 YYYY-MM-DD；空串 = 在职（此时不扣） */
  resignDate: string;
  /** 手填的扣除金额（元）；null = 不扣 */
  amount: number | null;
  /** 考勤工资（元/日）：折算工时的分母 */
  dailyWage: number | null;
  /** 实际工资（元/日）：与考勤工资的日差价 × 考勤天数 就是「差价」 */
  actualWage: number | null;
  /** 全部打卡记录（升序），扣除从最后一天往前分摊，可能跨月 */
  days: AttendanceDay[];
}

interface DeductionUserRow extends RowDataPacket {
  id: number;
  department_id: number | null;
  resign_date: string | null;
  deduction_amount: string | number | null;
  attendance_salary: string | number | null;
  actual_salary: string | number | null;
}

async function loadDeductionUser(userId: number): Promise<DeductionUserRow> {
  const pool = getPool();
  const [rows] = await pool.query<DeductionUserRow[]>(
    `SELECT u.\`id\`,${primaryDepartmentSql('u')} AS \`department_id\`,
            u.\`resign_date\`,u.\`deduction_amount\`,u.\`attendance_salary\`,u.\`actual_salary\`
       FROM \`user\` u
      WHERE u.\`id\` = ?
      LIMIT 1`,
    [userId],
  );
  const row = rows[0];
  if (!row) throw new ApiError('账号不存在');
  return row;
}

/** 页面打开某人的时候读一次：离职日期、金额、日工资、全部打卡。 */
export async function loadAttendanceDeduction(userId: number): Promise<AttendanceDeductionSource> {
  if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');
  const row = await loadDeductionUser(userId);
  return {
    userId: Number(row.id),
    resignDate: String(row.resign_date ?? ''),
    amount: toSalaryAmount(row.deduction_amount),
    dailyWage: toSalaryAmount(row.attendance_salary),
    actualWage: toSalaryAmount(row.actual_salary),
    days: await listAttendanceDays(userId),
  };
}

/** 金额合法区间：0 ~ 99 亿（decimal(12,2) 的上限），两位小数。 */
const MAX_DEDUCTION_AMOUNT = 9_999_999_999.99;

function normalizeAmount(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_DEDUCTION_AMOUNT) {
    throw new ApiError('扣除金额需要在 0 到 9999999999.99 元之间');
  }
  return Math.round(num * 100) / 100;
}

/**
 * 保存离职日期与扣除金额。
 *
 * 只动这两列：日工资在账号管理里维护，这里不碰 —— 一处输入口，
 * 免得两个页面各改一半、谁也不知道现在按哪个数算。
 */
export async function saveAttendanceDeduction(
  context: AdminContext,
  userId: number,
  resignDate: unknown,
  amount: unknown,
): Promise<{ resignDate: string; amount: number | null }> {
  if (!Number.isInteger(userId) || userId <= 0) throw new ApiError('请先选择人员');
  const row = await loadDeductionUser(userId);
  await assertUsersInScope(context, [{ id: Number(row.id), department_id: Number(row.department_id ?? 0) }]);

  const date = normalizeResignDate(resignDate) ?? '';
  const value = normalizeAmount(amount);

  await getPool().query(
    'UPDATE `user` SET `resign_date` = ?, `deduction_amount` = ?, `update_time` = ? WHERE `id` = ?',
    [date, value, nowSeconds(), userId],
  );
  return { resignDate: date, amount: value };
}
