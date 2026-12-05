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
import {
  columnLetter,
  compileTemplateFormula,
  extractTemplateHeader,
  normalizeTemplateFormula,
  normalizeTemplateMapping,
  parseTemplateText,
  renderSalaryWorkbook,
  suggestTemplateField,
  type SalarySheetRow,
  type SalaryTemplateField,
  type TemplateColumnMapping,
} from '../salary-sheet';
import {
  listSalariesForExport,
  loadSalaryExtras,
  type SalaryExportPaging,
  type SalaryListQuery,
} from './salary-service';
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
  /** 是否已经配过列对应关系：配过就按配置填，没配则按表头文字自动识别 */
  mapped: boolean;
  /** 模板归属项目（顶级 department.id）；0 = 通用，所有项目都看得到 */
  departmentId: number;
  /** 归属项目名；通用模板为空串 */
  departmentName: string;
}

interface TemplateRow extends RowDataPacket {
  id: number;
  name: string;
  file_name: string;
  size: number;
  create_time: number;
  creator_name: string;
  mapped: number | null;
  department_id: number | null;
  department_name: string | null;
}

function toMeta(row: TemplateRow): SalaryTemplateMeta {
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    fileName: String(row.file_name ?? ''),
    size: Number(row.size ?? 0),
    createTime: Number(row.create_time ?? 0),
    creatorName: String(row.creator_name ?? ''),
    mapped: Number(row.mapped ?? 0) > 0,
    departmentId: Number(row.department_id ?? 0),
    departmentName: String(row.department_name ?? ''),
  };
}

/**
 * 模板列表：新的在前，设置里默认选第一个。
 *
 * 传了项目就只回「这个项目的 + 通用（0）」：每个项目的工资表版式不同，
 * 混在一起选很容易把 A 项目的表发给 B 项目。不传 / 0 = 全部（设置里「全部项目」视图）。
 */
export async function listSalaryTemplates(departmentId = 0): Promise<SalaryTemplateMeta[]> {
  const pool = getPool();
  const projectId = Number(departmentId) > 0 ? Math.round(Number(departmentId)) : 0;
  const [rows] = await pool.query<TemplateRow[]>(
    `SELECT t.\`id\`,t.\`name\`,t.\`file_name\`,t.\`size\`,t.\`create_time\`,t.\`creator_name\`,
            (COALESCE(t.\`mapping\`, '') <> '') AS \`mapped\`,
            t.\`department_id\`,COALESCE(d.\`name\`, '') AS \`department_name\`
       FROM \`salary_export_template\` t
       LEFT JOIN \`department\` d ON d.\`id\` = t.\`department_id\`
      ${projectId > 0 ? 'WHERE t.`department_id` IN (0, ?)' : ''}
      ORDER BY t.\`id\` DESC`,
    projectId > 0 ? [projectId] : [],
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
  departmentId = 0,
): Promise<SalaryTemplateMeta> {
  if (buffer.length === 0) throw new ApiError('文件内容为空');
  if (buffer.length > MAX_SALARY_TEMPLATE_BYTES) {
    throw new ApiError(`模板文件不能超过 ${Math.round(MAX_SALARY_TEMPLATE_BYTES / 1024 / 1024)}MB`);
  }
  assertWorkbookBuffer(buffer, fileName);

  const pool = getPool();
  const projectId = Number(departmentId) > 0 ? Math.round(Number(departmentId)) : 0;
  let departmentName = '';
  if (projectId > 0) {
    const [deptRows] = await pool.query<Array<{ name: string } & RowDataPacket>>(
      'SELECT `name` FROM `department` WHERE `id` = ? LIMIT 1',
      [projectId],
    );
    const dept = deptRows[0];
    if (!dept) throw new ApiError('模板所属项目不存在，请刷新页面重试');
    departmentName = String(dept.name ?? '');
  }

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
    'INSERT INTO `salary_export_template` (`name`,`file_name`,`content`,`size`,`department_id`,`creator_id`,`creator_name`,`create_time`) VALUES (?,?,?,?,?,?,?,?)',
    [name, fileName.slice(0, 200), buffer, buffer.length, projectId, admin.id, creatorName, ts],
  );

  return {
    id: Number(result.insertId),
    name,
    fileName: fileName.slice(0, 200),
    size: buffer.length,
    createTime: ts,
    creatorName,
    // 刚上传的模板还没配对应关系，设置里会出现「对应关系」按钮等人工确认。
    mapped: false,
    departmentId: projectId,
    departmentName,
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

interface LoadedTemplate {
  content: Buffer;
  mapping: TemplateColumnMapping | null;
  /** 模板归属项目；0 = 通用 */
  departmentId: number;
}

/** 取模板原件与已保存的对应关系。对应关系存 JSON 文本，解析不了就按「没配」处理。 */
async function loadTemplate(id: number): Promise<LoadedTemplate> {
  const pool = getPool();
  const [rows] = await pool.query<
    Array<{ content: Buffer; mapping: string | null; department_id: number | null } & RowDataPacket>
  >(
    'SELECT `content`,`mapping`,`department_id` FROM `salary_export_template` WHERE `id` = ?',
    [id],
  );
  const row = rows[0];
  if (!row?.content) throw new ApiError('模板不存在，请重新上传');
  const content = Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content);

  let parsed: unknown = null;
  const raw = String(row.mapping ?? '').trim();
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 库里的 JSON 被手工改坏：退回自动识别，不让导出整条挂掉。
      parsed = null;
    }
  }
  return {
    content,
    mapping: normalizeTemplateMapping(parsed),
    departmentId: Number(row.department_id ?? 0),
  };
}

/** 「对应关系」弹窗的一行：模板列 + 已配的字段，或者一条公式 / 一段文本。 */
export interface SalaryTemplateMappingColumn {
  column: number;
  label: string;
  field: SalaryTemplateField | null;
  /** 公式列：`{I}` 这类占位符导出时换成当前行，如 `=ROUND({I}*{J},0)` */
  formula: string | null;
  /** 文本列：每行都填这段文字，`{字段名}` 按人替换，`{你好{5}}` 只填 5 行 */
  text: string | null;
}

export interface SalaryTemplateMappingView {
  id: number;
  headerRow: number;
  columns: SalaryTemplateMappingColumn[];
  /** 是否保存过：false 时 field 全是按列名猜出来的建议值 */
  saved: boolean;
}

/**
 * 读出模板表头，并把已保存的对应关系叠上去。
 *
 * 没保存过的列用 `suggestTemplateField` 预选：管理员点开就有七成是对的，
 * 剩下的改几个下拉就完事，比从「不填写」开始一列列选快得多。
 */
export async function getSalaryTemplateMapping(id: number): Promise<SalaryTemplateMappingView> {
  const { content, mapping } = await loadTemplate(id);
  const header = await extractTemplateHeader(content);

  const columns = header.columns.map((item) => {
    const saved = mapping?.columns[item.column];
    // 公式 / 文本列不再给字段建议：这一列已经不是「填哪个字段」了。
    const custom = saved && typeof saved === 'object' ? saved : null;
    const formula = custom && 'formula' in custom ? custom.formula : null;
    const text = custom && 'text' in custom ? custom.text : null;
    return {
      column: item.column,
      label: item.label,
      field:
        formula || text
          ? null
          : typeof saved === 'string'
            ? saved
            : suggestTemplateField(item.label),
      formula,
      text,
    };
  });

  return { id, headerRow: header.headerRow, columns, saved: Boolean(mapping) };
}

/**
 * 保存对应关系（整表覆盖）。
 *
 * 至少要配一列：一列都不配就存下来，导出时到底按配置还是按自动识别就说不清了；
 * 想回到自动识别，把模板删掉重新上传即可。
 */
export async function saveSalaryTemplateMapping(
  id: number,
  input: { headerRow?: unknown; columns?: unknown },
): Promise<{ id: number; columns: number }> {
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('模板不存在');

  const headerRow = Math.round(Number(input.headerRow ?? 0));
  if (!Number.isInteger(headerRow) || headerRow <= 0 || headerRow > 1000) {
    throw new ApiError('模板表头行不合法，请重新打开对应关系');
  }

  const mapping = normalizeTemplateMapping({ headerRow, columns: input.columns });
  if (!mapping) throw new ApiError('至少要给一列选择填写内容');

  // 字段重复会让同一列的数被写进两列，先拦住，避免导出后才发现对不上；
  // 公式列不参与这条校验（公式本来就可以重复引用同一列）。
  const fields = Object.values(mapping.columns).filter(
    (value): value is SalaryTemplateField => typeof value === 'string',
  );
  if (new Set(fields).size !== fields.length) {
    throw new ApiError('同一项内容不能对应到多列，请检查后重试');
  }

  // 文本列先看写法：花括号里的字段名写错、行数写成 0 都要在保存时拦住，
  // 别等导出几十人的表时才发现这一列整列没填。
  const rawColumns = input.columns;
  if (rawColumns && typeof rawColumns === 'object') {
    for (const [key, value] of Object.entries(rawColumns as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const record = value as { formula?: unknown; text?: unknown };
      const column = Number(key);
      const where = Number.isInteger(column) && column > 0 ? columnLetter(column) : key;
      if (record.formula !== undefined) {
        // 公式写成 `=` 或花括号不配对时归一会把它丢掉；悄悄少一列比报错更难查。
        if (!normalizeTemplateFormula(record.formula)) {
          throw new ApiError(`第 ${where} 列的公式写法不对：以 = 开头、花括号成对、不要换行`);
        }
        continue;
      }
      if (parseTemplateText(record.text)) continue;
      throw new ApiError(
        `第 ${where} 列的文本写法不对：花括号里只能写系统字段名（如 {姓名}），只想填前几行写成 {你好{5}}`,
      );
    }
  }

  // 公式按第 1 行试编译一次：字段名写错要当场说清楚，别等到导出几十人的表时才炸。
  // 字段没配列不再算错：导出时直接把这个人的数值代进公式，所以这里给个占位的 0。
  const fieldColumns = new Map<SalaryTemplateField, number>();
  for (const [key, value] of Object.entries(mapping.columns)) {
    if (typeof value === 'string') fieldColumns.set(value, Number(key));
  }
  for (const value of Object.values(mapping.columns)) {
    if (typeof value !== 'object') continue;
    // 文本列在归一那一步已经解析过，这里只管公式。
    if ('text' in value) continue;
    compileTemplateFormula(value.formula, {
      rowNumber: 1,
      resolveField: (field) => {
        const column = fieldColumns.get(field);
        return column === undefined ? null : columnLetter(column);
      },
      resolveFieldValue: () => 0,
    });
  }

  const pool = getPool();
  const [result] = await pool.query<ResultSetHeader>(
    'UPDATE `salary_export_template` SET `mapping` = ? WHERE `id` = ?',
    [JSON.stringify(mapping), id],
  );
  if (result.affectedRows === 0) throw new ApiError('模板不存在或已被删除');

  return { id, columns: fields.length };
}

/** 这些字段在 user 表里是密文或平时不进列表，只有模板映射了才去查。 */
const EXTRA_FIELDS: readonly SalaryTemplateField[] = [
  'idCard',
  'mobile',
  'bankName',
  'bankAccount',
  'bankCode',
];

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
  paging?: SalaryExportPaging,
): Promise<SalaryTemplateExportResult> {
  if (!Number.isInteger(templateId) || templateId <= 0) throw new ApiError('请选择导出模板');

  const { rows, total, truncated } = await listSalariesForExport(context, query);
  if (rows.length === 0) throw new ApiError('没有符合当前筛选条件的工资数据可导出');

  const template = await loadTemplate(templateId);
  // 模板按项目区分：拿别的项目的版式导本项目的表，签名栏、列口径全是错的，直接拦住。
  if (
    template.departmentId > 0 &&
    Number(query.departmentId) > 0 &&
    template.departmentId !== Number(query.departmentId)
  ) {
    throw new ApiError('该模板属于其他项目，请选择本项目的模板');
  }

  // 只有映射里勾了身份证 / 银行卡这类字段才去解密：平时不碰这几列。
  const needsExtras =
    template.mapping !== null &&
    Object.values(template.mapping.columns).some(
      (field) => typeof field === 'string' && EXTRA_FIELDS.includes(field),
    );
  const extras = needsExtras ? await loadSalaryExtras(rows.map((row) => row.id)) : new Map();

  const sheetRows: SalarySheetRow[] = rows.map((row) => {
    const extra = extras.get(row.id);
    return {
      name: row.nickname,
      project: row.departmentName,
      position: row.position,
      attendanceSalary: row.attendanceSalary,
      actualSalary: row.actualSalary,
      deductionSalary: row.deductionSalary,
      monthDays: row.monthDays,
      finalSalary: row.finalSalary,
      actualFinalSalary: row.actualFinalSalary,
      diff: row.diff,
      paid: row.paid,
      idCard: extra?.idCard,
      mobile: extra?.mobile,
      bankName: extra?.bankName,
      bankAccount: extra?.bankAccount,
      bankCode: extra?.bankCode,
    };
  });

  const buffer = await renderSalaryWorkbook(template.content, sheetRows, {
    mapping: template.mapping,
    month: query.month,
    paging,
  });

  return {
    fileName: timestampedFileName(`工资表-${query.month}`),
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    base64: buffer.toString('base64'),
    total,
    truncated,
  };
}
