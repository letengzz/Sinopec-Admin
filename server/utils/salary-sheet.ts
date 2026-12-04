/**
 * 工资表模板渲染。
 *
 * 与考勤模板同一套路：单位交上来的工资表有自己的版式（合并单元格、签字栏、合计行），
 * 用代码重画一遍永远差一点，所以这里只做一件事 —— **打开管理员上传的原件，
 * 按表头找到该填的列，把数字填进去**，其余一个字节都不动。
 *
 * 表头是靠列名认的（不写死列序），所以列顺序不同、多几列说明列都能直接用：
 *   姓名 / 项目 / 职位 / 考勤工资（日薪）/ 考勤工时（天）/ 考勤最终工资 /
 *   实际工资 / 实际最终工资 / 差价 / 是否发薪
 * 找到「姓名」所在行即为表头行，其下一行开始填人；遇到「合计 / 签字」这类行就停，
 * 不会把人名盖到合计行上。
 */
import ExcelJS from 'exceljs';
import { ApiError } from './http';

type ExcelLoadInput = Parameters<ExcelJS.Xlsx['load']>[0];

/** 一个人要填进表里的一行。金额与工时已经是算好的数，渲染层不做任何换算。 */
export interface SalarySheetRow {
  name: string;
  project: string;
  position: string;
  /** 考勤工资（元/日），未定薪 = null（留空） */
  attendanceSalary: number | null;
  /** 实际工资（元/日），没填 = null（留空） */
  actualSalary?: number | null;
  /** 当月考勤工时（天）：小时已按当月标准日工时折过，与列表同一列同口径 */
  monthDays: number;
  /** 考勤最终工资（元），未定薪 = null（留空） */
  finalSalary: number | null;
  /** 实际最终工资（元）= 工时（天）× 实际日工资；没填实际工资 = null（留空） */
  actualFinalSalary?: number | null;
  /** 差价（元）=（实际日薪 − 考勤日薪）× 工时（天）；缺一个日薪 = null（留空） */
  diff?: number | null;
  /** 是否发薪；未来用不到时留 undefined，对应列就不填 */
  paid?: boolean;
}

interface ColumnRoles {
  name: number;
  project?: number;
  position?: number;
  dailyWage?: number;
  days?: number;
  finalSalary?: number;
  actualWage?: number;
  actualFinal?: number;
  diff?: number;
  paid?: number;
}

function text(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return '';
  if (typeof value === 'object') {
    const rich = value as ExcelJS.CellRichTextValue;
    if (Array.isArray(rich.richText)) return rich.richText.map((part) => part.text).join('');
    const formula = value as ExcelJS.CellFormulaValue;
    if ('formula' in formula || 'sharedFormula' in formula) {
      return typeof formula.result === 'string' ? formula.result : '';
    }
    const link = value as ExcelJS.CellHyperlinkValue;
    if ('text' in link) return String(link.text ?? '');
  }
  return '';
}

/** 去掉空白再比对表头：模板里「姓 名」「考 勤 工 资」都可能带空格或换行。 */
function label(cell: ExcelJS.Cell): string {
  return text(cell).replace(/\s+/g, '');
}

/**
 * 表头文字 → 这一列该填什么。
 *
 * 顺序有讲究：「考勤工资」必须先于笼统的「工资」判断，否则会被当成最终工资；
 * 「工时」也要排除掉「工资」二字，避免「工资工时」这种写法的误判。
 */
function matchRole(raw: string): keyof ColumnRoles | null {
  if (!raw) return null;
  if (raw.includes('姓名') || raw === '名字') return 'name';
  if (raw.includes('项目') || raw.includes('部门')) return 'project';
  if (raw.includes('职位') || raw.includes('岗位') || raw.includes('工种')) return 'position';
  if (raw.includes('发薪') || raw.includes('发放')) return 'paid';
  // 「实际」相关必须排在笼统的「工资」前面，否则「实际最终工资」会被当成最终工资。
  if (raw.includes('差价') || raw.includes('差额')) return 'diff';
  if (raw.includes('实际') && raw.includes('最终')) return 'actualFinal';
  if (raw.includes('实际') && raw.includes('工资')) return 'actualWage';
  if (raw.includes('工时')) return 'days';
  if (raw.includes('考勤工资') || raw.includes('日工资') || raw.includes('日薪')) return 'dailyWage';
  if (raw.includes('实发') || raw.includes('应发') || raw.includes('最终工资')) return 'finalSalary';
  // 只写「工资」的列按最终工资处理：这是工资表，合计的自然是实发数。
  if (raw.includes('工资')) return 'finalSalary';
  return null;
}

function findHeader(worksheet: ExcelJS.Worksheet): { row: number; columns: ColumnRoles } {
  const scanRows = Math.min(worksheet.rowCount, 30);
  for (let rowNumber = 1; rowNumber <= scanRows; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const columns: Partial<ColumnRoles> = {};
    row.eachCell({ includeEmpty: false }, (cell, columnNumber) => {
      const role = matchRole(label(cell));
      // 同名表头只认第一列：合并单元格里的重复文字不该覆盖真正的数据列。
      if (role && columns[role] === undefined) columns[role] = columnNumber;
    });
    // 有姓名 + 任意一列能填的数就算表头行：模板只写「姓名 + 实际最终工资」也该能用。
    const hasValue =
      columns.days ??
      columns.finalSalary ??
      columns.dailyWage ??
      columns.actualFinal ??
      columns.actualWage ??
      columns.diff;
    if (columns.name && hasValue !== undefined) {
      return { row: rowNumber, columns: columns as ColumnRoles };
    }
  }
  throw new ApiError(
    '模板里没找到「姓名 + 工资/工时」表头行，请确认表头写的是「姓名」「考勤工资」「考勤工时」「考勤最终工资」这类列名',
  );
}

/** 合计行、签字栏：填到这里就该停，不能再往下写人名。 */
const SUMMARY_PATTERN = /^(合计|小计|总计|负责人|签字|制表|审核|批准|备注)/u;

function writeRow(
  worksheet: ExcelJS.Worksheet,
  rowNumber: number,
  columns: ColumnRoles,
  item: SalarySheetRow,
): void {
  const row = worksheet.getRow(rowNumber);
  const put = (column: number | undefined, value: string | number | null | undefined): void => {
    if (column === undefined) return;
    const cell = row.getCell(column);
    cell.value = value === null || value === undefined ? '' : value;
  };

  put(columns.name, item.name);
  put(columns.project, item.project);
  put(columns.position, item.position);
  put(columns.dailyWage, item.attendanceSalary);
  put(columns.actualWage, item.actualSalary);
  put(columns.days, item.monthDays);
  put(columns.finalSalary, item.finalSalary);
  put(columns.actualFinal, item.actualFinalSalary);
  put(columns.diff, item.diff);
  if (columns.paid !== undefined && item.paid !== undefined) {
    put(columns.paid, item.paid ? '已发放' : '未发放');
  }
}

/**
 * 把工资行填进模板，返回新的工作簿。
 *
 * 行数不够时直接报错而不是覆盖到合计行上：宁可让导出失败并说清楚「模板只留了 N 行」，
 * 也不要交出一张把合计算成某个人的工资表。
 */
export async function renderSalaryWorkbook(
  template: Buffer,
  rows: readonly SalarySheetRow[],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  // exceljs 自带的 @types/node 与项目的 Buffer 泛型定义不是同一份，按它的签名对齐。
  await workbook.xlsx.load(template as unknown as ExcelLoadInput);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new ApiError('模板里没有工作表');

  const header = findHeader(worksheet);
  let rowNumber = header.row + 1;

  for (const item of rows) {
    // 跳过模板里可能存在的空行？不跳：空行也是人该填的位置，按顺序填下去最可预期。
    const nameCell = worksheet.getRow(rowNumber).getCell(header.columns.name);
    const existing = label(nameCell);
    if (SUMMARY_PATTERN.test(existing)) {
      throw new ApiError(
        `模板只留了 ${rowNumber - header.row - 1} 行，本次要填 ${rows.length} 人；请换一份行数够的模板`,
      );
    }
    writeRow(worksheet, rowNumber, header.columns, item);
    rowNumber += 1;
  }

  const buffer = await workbook.xlsx.writeBuffer();
  // exceljs 自带的 @types/node 与项目的 Buffer 泛型不是同一份，按它的签名对齐。
  return Buffer.from(buffer as unknown as ArrayBuffer);
}
