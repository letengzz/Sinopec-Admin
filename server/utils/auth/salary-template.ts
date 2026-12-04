/**
 * 工资导出模板：存取 + 按模板填表。
 *
 * 模板是管理员上传的工资表原件（本单位的版式），导出时原样打开再填数。
 * 这里只负责两件事：
 *   1. 模板的增删查（二进制存库，避免部署换机器丢文件）；
 *   2. 把工资列表查出来，交给渲染层填进模板。
 *
 * 数字口径与列表完全一致：同一个 service、同一套判定规则，
 * 屏幕上看到什么，导出的表里就是什么。
 */
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { getPool } from '../../database/pool';
import { ApiError } from '../http';
import { renderSalaryWorkbook, type SalarySheetRow } from '../salary-sheet';
import { listSalariesForExport, type SalaryListQuery } from './salary-service';
import type { AdminContext } from './rbac';
import { nowSeconds } from './token';
import { timestampedFileName } from './user-import';

/** 模板文件大小上限：一份工资表原件也就几十 KB。 */
export const MAX_SALARY_TEMPLATE_BYTES = 5 * 1024 * 1024;
/** 模板数量上限：再多也记不住哪个是哪个。 */
export const MAX_SALARY_TEMPLATE_COUNT = 20;

export interface SalaryTemplateMeta {
  id: number;
  name: string;
  fileName: string;
  size: number;
  createTime: number;
  creatorName: string;
}

interface TemplateRow extends RowDataPacket {
  id: number;
  name: string;
  file_name: string;
  size: number;
  create_time: number;
  creator_name: string;
}

function toMeta(row: TemplateRow): SalaryTemplateMeta {
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    fileName: String(row.file_name ?? ''),
    size: Number(row.size ?? 0),
    createTime: Number(row.create_time ?? 0),
    creatorName: String(row.creator_name ?? ''),
  };
}

/** 模板列表：新的在前，设置里默认选第一个。 */
export async function listSalaryTemplates(): Promise<SalaryTemplateMeta[]> {
  const pool = getPool();
  const [rows] = await pool.query<TemplateRow[]>(
    'SELECT `id`,`name`,`file_name`,`size`,`create_time`,`creator_name` FROM `salary_export_template` ORDER BY `id` DESC',
  );
  return rows.map(toMeta);
}

/** xlsx 是 zip，开头必须是 PK；顺手挡掉改了扩展名的图片/文档。 */
function assertWorkbookBuffer(buffer: Buffer, fileName: string): void {
  if (!/\.(xlsx|xlsm)$/i.test(fileName)) {
    throw new ApiError('模板只支持 .xlsx 格式（.xls 请先另存为 .xlsx）');
  }
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new ApiError('文件内容不是有效的 Excel 工作簿');
  }
}

export async function saveSalaryTemplate(
  buffer: Buffer,
  fileName: string,
  admin: { id: number; username: string; nickname?: string },
): Promise<SalaryTemplateMeta> {
  if (buffer.length === 0) throw new ApiError('文件内容为空');
  if (buffer.length > MAX_SALARY_TEMPLATE_BYTES) {
    throw new ApiError(`模板文件不能超过 ${Math.round(MAX_SALARY_TEMPLATE_BYTES / 1024 / 1024)}MB`);
  }
  assertWorkbookBuffer(buffer, fileName);

  const pool = getPool();
  const [countRows] = await pool.query<Array<{ total: number } & RowDataPacket>>(
    'SELECT COUNT(*) AS `total` FROM `salary_export_template`',
  );
  if (Number(countRows[0]?.total ?? 0) >= MAX_SALARY_TEMPLATE_COUNT) {
    throw new ApiError(`最多保存 ${MAX_SALARY_TEMPLATE_COUNT} 个模板，请先删除不用的`);
  }

  const name = fileName.replace(/\.[^.]+$/u, '').slice(0, 100) || '工资表模板';
  const ts = nowSeconds();
  const creatorName = (admin.nickname || admin.username).slice(0, 50);
  const [result] = await pool.query<ResultSetHeader>(
    'INSERT INTO `salary_export_template` (`name`,`file_name`,`content`,`size`,`creator_id`,`creator_name`,`create_time`) VALUES (?,?,?,?,?,?,?)',
    [name, fileName.slice(0, 200), buffer, buffer.length, admin.id, creatorName, ts],
  );

  return {
    id: Number(result.insertId),
    name,
    fileName: fileName.slice(0, 200),
    size: buffer.length,
    createTime: ts,
    creatorName,
  };
}

export async function deleteSalaryTemplate(id: number): Promise<void> {
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('模板不存在');
  const pool = getPool();
  const [result] = await pool.query<ResultSetHeader>(
    'DELETE FROM `salary_export_template` WHERE `id` = ?',
    [id],
  );
  if (result.affectedRows === 0) throw new ApiError('模板不存在或已被删除');
}

async function loadTemplateContent(id: number): Promise<Buffer> {
  const pool = getPool();
  const [rows] = await pool.query<Array<{ content: Buffer } & RowDataPacket>>(
    'SELECT `content` FROM `salary_export_template` WHERE `id` = ?',
    [id],
  );
  const content = rows[0]?.content;
  if (!content) throw new ApiError('模板不存在，请重新上传');
  return Buffer.isBuffer(content) ? content : Buffer.from(content);
}

export interface SalaryTemplateExportResult {
  fileName: string;
  mime: string;
  base64: string;
  total: number;
  truncated: boolean;
}

/**
 * 导出工资表（填进上传的模板）。
 *
 * 筛选条件与列表共用 `normalizeSalaryQuery`，所以导出的就是屏幕上那一批人；
 * 没有数据时直接报错，不生成一张只剩表头的文件。
 */
export async function buildSalaryTemplateExport(
  context: AdminContext,
  query: SalaryListQuery,
  templateId: number,
): Promise<SalaryTemplateExportResult> {
  if (!Number.isInteger(templateId) || templateId <= 0) throw new ApiError('请选择导出模板');

  const { rows, total, truncated } = await listSalariesForExport(context, query);
  if (rows.length === 0) throw new ApiError('没有符合当前筛选条件的工资数据可导出');

  const sheetRows: SalarySheetRow[] = rows.map((row) => ({
    name: row.nickname,
    project: row.departmentName,
    position: row.position,
    attendanceSalary: row.attendanceSalary,
    actualSalary: row.actualSalary,
    monthDays: row.monthDays,
    finalSalary: row.finalSalary,
    actualFinalSalary: row.actualFinalSalary,
    diff: row.diff,
    paid: row.paid,
  }));

  const template = await loadTemplateContent(templateId);
  const buffer = await renderSalaryWorkbook(template, sheetRows);

  return {
    fileName: timestampedFileName(`工资表-${query.month}`),
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    base64: buffer.toString('base64'),
    total,
    truncated,
  };
}
