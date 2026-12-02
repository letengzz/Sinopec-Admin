/**
 * 工资表：列表与导出。
 *
 * 数据就只有 `user` 表上的 `attendance_salary` / `actual_salary` 两个字段
 * （在用户管理里维护，导入账号时也能带进来）。**不另建月度工资表**：
 * 现在系统里只有「这个人一个月多少钱」这一个口径，多建一张表只会让两处数字
 * 各说各话，还得再写一套同步逻辑。
 *
 * 数据范围直接复用账号列表那套判据（`buildUserListConditions`）：
 * 非超管只能看到自己管辖项目里的人，前端传的部门筛选只能在这个范围内再收窄。
 * 工资是最敏感的一列，这条不能在前端「顺手过滤一下」了事。
 */
import type { RowDataPacket } from 'mysql2/promise';
import * as XLSX from 'xlsx';
import { getPool } from '../../database/pool';
import type { AdminContext } from './rbac';
import {
  MAX_EXPORT_ROWS,
  buildUserListConditions,
  loadUserDepartments,
  toSalaryAmount,
  type UserListQuery,
} from './user-service';
import { primaryDepartmentSql } from './user-department';

/** 定薪状态：空 = 不限，set = 至少填了一个工资，unset = 两个都没填 */
export type SalaryState = '' | 'set' | 'unset';

export interface SalaryListQuery {
  page: number;
  limit: number;
  keyword: string;
  /** 部门 id（含子部门），0 = 不限 */
  departmentId: number;
  state: SalaryState;
}

/**
 * 查询参数归一：非法值一律退回默认，不抛错。
 *
 * 列表接口是「随便点一下都会打」的接口，参数脏了应该退化成「不筛选」，
 * 而不是弹一个 400 让页面白屏。
 */
export function normalizeSalaryQuery(raw: unknown): SalaryListQuery {
  const value = (raw ?? {}) as Record<string, unknown>;
  const page = Math.max(1, Number(value.page ?? 1) || 1);
  const limit = Math.min(100, Math.max(1, Number(value.limit ?? 10) || 10));
  const keyword = typeof value.keyword === 'string' ? value.keyword.trim() : '';
  const departmentId = Math.max(0, Number(value.departmentId ?? 0) || 0);
  const state: SalaryState =
    value.state === 'set' || value.state === 'unset' ? value.state : '';
  return { page, limit, keyword, departmentId, state };
}

export interface SalaryRow {
  id: number;
  username: string;
  nickname: string;
  /** 全部项目名称，按展示顺序拼接；未分配 = 空串 */
  departmentName: string;
  position: string;
  /** 考勤工资（元），未定薪 = null（与 0 元区分） */
  attendanceSalary: number | null;
  /** 实际工资（元），未定薪 = null */
  actualSalary: number | null;
  /** enable / disable */
  status: string;
}

interface SalaryDbRow extends RowDataPacket {
  id: number;
  username: string;
  nickname: string;
  department_id: number | null;
  position: string | null;
  attendance_salary: string | number | null;
  actual_salary: string | number | null;
  status: string;
}

/** 工资表的筛选面比账号列表窄，其余维度一律「不限」交给公共构造器。 */
function toUserListQuery(query: SalaryListQuery): UserListQuery {
  return {
    page: query.page,
    limit: query.limit,
    keyword: query.keyword,
    status: '',
    gender: '',
    departmentId: query.departmentId,
    roleId: 0,
    excludeRoleId: 0,
    excludeSelf: false,
  };
}

/** 项目的展示名：主项目在前，额外归属接在后面，去重后用顿号连起来。 */
function joinDepartmentNames(
  primaryId: number,
  extraIds: number[],
  names: Map<number, string>,
): string {
  return [...new Set([primaryId, ...extraIds])]
    .filter((id) => id > 0)
    .map((id) => names.get(id))
    .filter((name): name is string => Boolean(name))
    .join('、');
}

async function querySalaryRows(
  context: AdminContext,
  query: SalaryListQuery,
  limit: number,
  offset: number,
): Promise<{ rows: SalaryRow[]; total: number }> {
  const { where, params, departments } = await buildUserListConditions(
    context,
    toUserListQuery(query),
  );

  // 定薪状态：以「两个字段都为空」为未定薪。用它而不是 `= 0`，
  // 是因为 0 元和「还没谈」是两件事，后者才是没定薪。
  if (query.state === 'set') {
    where.push('(`attendance_salary` IS NOT NULL OR `actual_salary` IS NOT NULL)');
  } else if (query.state === 'unset') {
    where.push('(`attendance_salary` IS NULL AND `actual_salary` IS NULL)');
  }

  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const pool = getPool();
  const [[countRows], [rawRows]] = await Promise.all([
    pool.query<Array<{ total: number } & RowDataPacket>>(
      `SELECT COUNT(*) AS total FROM \`user\` ${clause}`,
      params,
    ),
    pool.query<SalaryDbRow[]>(
      `SELECT \`id\`,\`username\`,\`nickname\`,${primaryDepartmentSql()} AS \`department_id\`,\`position\`,
              \`attendance_salary\`,\`actual_salary\`,\`status\`
         FROM \`user\` ${clause}
        ORDER BY \`id\` ASC
        LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    ),
  ]);

  const departmentNames = new Map(departments.map((dept) => [dept.id, dept.name]));
  const projectMap = await loadUserDepartments(rawRows.map((row) => row.id));

  return {
    total: Number(countRows[0]?.total ?? 0),
    rows: rawRows.map((row) => ({
      id: row.id,
      username: row.username,
      nickname: row.nickname,
      departmentName: joinDepartmentNames(
        Number(row.department_id ?? 0),
        projectMap.get(row.id) ?? [],
        departmentNames,
      ),
      position: row.position ?? '',
      attendanceSalary: toSalaryAmount(row.attendance_salary),
      actualSalary: toSalaryAmount(row.actual_salary),
      status: row.status,
    })),
  };
}

export async function listSalaries(
  context: AdminContext,
  query: SalaryListQuery,
): Promise<{ list: SalaryRow[]; total: number; page: number; limit: number }> {
  const { rows, total } = await querySalaryRows(
    context,
    query,
    query.limit,
    (query.page - 1) * query.limit,
  );
  return { list: rows, total, page: query.page, limit: query.limit };
}

/**
 * 导出用：不分页，一次取到上限 +1 条，多出来的那条只用来判断「被截断了」。
 * 与列表共用同一套 where，所以屏幕上看到什么，导出的就是什么。
 */
export async function listSalariesForExport(
  context: AdminContext,
  query: SalaryListQuery,
): Promise<{ rows: SalaryRow[]; total: number; truncated: boolean }> {
  const { rows, total } = await querySalaryRows(context, query, MAX_EXPORT_ROWS + 1, 0);
  const truncated = rows.length > MAX_EXPORT_ROWS;
  return { rows: truncated ? rows.slice(0, MAX_EXPORT_ROWS) : rows, total, truncated };
}

export interface SalaryExportMeta {
  operator: string;
  exportedAt: string;
  traceId: string;
}

/**
 * 生成工资表 xlsx。
 *
 * 只放工资相关的列 —— 银行卡、身份证这些涉密字段一张工资表也用不上，
 * 少放一列就少一次外泄的机会。金额写成数字（不是字符串），
 * 导出的人拿去做合计、排序时才不用先「转为数值」。
 */
export function buildSalaryExportFile(
  rows: readonly SalaryRow[],
  meta?: SalaryExportMeta,
): Buffer {
  const header = ['姓名', '账号', '项目', '职位', '考勤工资', '实际工资', '定薪状态', '账号状态'];
  const body = rows.map((row) => [
    row.nickname,
    row.username,
    row.departmentName,
    row.position,
    row.attendanceSalary ?? '',
    row.actualSalary ?? '',
    row.attendanceSalary === null && row.actualSalary === null ? '未定薪' : '已定薪',
    row.status === 'disable' ? '停用' : '启用',
  ]);

  const sheet = XLSX.utils.aoa_to_sheet([
    header,
    ...body,
    ...(meta
      ? [[], [`# 本文件由 ${meta.operator} 于 ${meta.exportedAt} 导出（追踪号 ${meta.traceId}）。仅限内部使用，禁止外传。`]]
      : []),
  ]);
  sheet['!cols'] = [
    { wch: 14 },
    { wch: 16 },
    { wch: 26 },
    { wch: 16 },
    { wch: 12 },
    { wch: 12 },
    { wch: 10 },
    { wch: 10 },
  ];

  const workbook = XLSX.utils.book_new();
  if (meta) {
    workbook.Props = {
      Title: '工资表',
      Subject: '工资数据，仅限内部使用',
      Author: meta.operator,
      Comments: `导出时间 ${meta.exportedAt}；追踪号 ${meta.traceId}；禁止外传。`,
      LastAuthor: meta.operator,
      CreatedDate: new Date(),
    };
  }
  XLSX.utils.book_append_sheet(workbook, sheet, '工资表');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
