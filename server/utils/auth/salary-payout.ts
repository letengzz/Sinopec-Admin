/**
 * 工资发放标记：一个月一行，只记「已发放」。
 *
 * 没有记录就是未发放 —— 不存 0/1 两套状态，少一处可以互相矛盾的真相。
 * 列表里每一行的「是否发薪」都看当前月份这一行，导出表同理。
 */
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import type { AdminContext } from './rbac';
import { nowSeconds } from './token';

export interface SalaryPayoutMonth {
  /** YYYY-MM */
  month: string;
  paid: boolean;
  /** 标记发放的时间（秒），未发放 = 0 */
  paidTime: number;
  operatorName: string;
}

interface PayoutRow extends RowDataPacket {
  month: string;
  paid_time: number;
  operator_name: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatMonth(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

/** 最近 12 个月（含当月），新的在前。弹窗默认列这些月份。 */
export function recentMonths(count = 12): string[] {
  const base = new Date();
  const months: string[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    months.push(formatMonth(new Date(base.getFullYear(), base.getMonth() - offset, 1)));
  }
  return months;
}

export function isMonthKey(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/** 当前月份是否已发放：列表与导出共用。 */
export async function isMonthPaid(month: string): Promise<boolean> {
  if (!isMonthKey(month)) return false;
  const pool = getPool();
  const [rows] = await pool.query<Array<{ month: string } & RowDataPacket>>(
    'SELECT `month` FROM `salary_payout` WHERE `month` = ? LIMIT 1',
    [month],
  );
  return rows.length > 0;
}

/**
 * 发放弹窗的月份列表：最近 12 个月 + 历史上标记过的月份（去重，倒序）。
 *
 * 只列最近 12 个月会让「三年前那笔到底发没发」无处可查；
 * 把所有记录过的月份并进来，历史才查得到。
 */
export async function listSalaryPayouts(): Promise<SalaryPayoutMonth[]> {
  const pool = getPool();
  const [rows] = await pool.query<PayoutRow[]>(
    'SELECT `month`,`paid_time`,`operator_name` FROM `salary_payout` ORDER BY `month` DESC',
  );
  const paidMap = new Map(rows.map((row) => [String(row.month), row]));

  const months = [
    ...new Set([...recentMonths(), ...rows.map((row) => String(row.month))]),
  ].sort((left, right) => right.localeCompare(left));

  return months.map((month) => {
    const record = paidMap.get(month);
    return {
      month,
      paid: Boolean(record),
      paidTime: Number(record?.paid_time ?? 0),
      operatorName: String(record?.operator_name ?? ''),
    };
  });
}

/** 一次最多标记 24 个月：一年多，足够补录，也不会因为手滑改到十几年。 */
const MAX_PAYOUT_MONTHS = 24;

/**
 * 标记 / 取消标记若干个月的发放状态。
 *
 * `paid = false` 是**删掉记录**而不是写 0：未发放就是这个月没有记录。
 */
export async function setSalaryPayout(
  context: AdminContext,
  months: unknown,
  paid: unknown,
): Promise<{ months: string[]; paid: boolean }> {
  const list = Array.isArray(months) ? months : [];
  const normalized = [...new Set(list.filter(isMonthKey))].sort();
  if (normalized.length === 0) throw new ApiError('请选择要标记的月份');
  if (normalized.length > MAX_PAYOUT_MONTHS) {
    throw new ApiError(`一次最多标记 ${MAX_PAYOUT_MONTHS} 个月`);
  }
  if (typeof paid !== 'boolean') throw new ApiError('发放状态不正确');

  const pool = getPool();
  const ts = nowSeconds();
  const operatorName = (context.admin.nickname || context.admin.username).slice(0, 50);

  if (paid) {
    const rows = normalized.map((month) => [month, ts, context.admin.id, operatorName, ts]);
    await pool.query<ResultSetHeader>(
      'INSERT INTO `salary_payout` (`month`,`paid_time`,`operator_id`,`operator_name`,`update_time`) VALUES ? ON DUPLICATE KEY UPDATE `paid_time`=VALUES(`paid_time`),`operator_id`=VALUES(`operator_id`),`operator_name`=VALUES(`operator_name`),`update_time`=VALUES(`update_time`)',
      [rows],
    );
  } else {
    await pool.query('DELETE FROM `salary_payout` WHERE `month` IN (?)', [normalized]);
  }

  return { months: normalized, paid };
}
