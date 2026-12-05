/**
 * 分包考勤表模板渲染。
 *
 * 为什么要「填模板」而不是「生成表格」：交上去的那张表有固定的版式 ——
 * 合并单元格、边框、行高、签字栏，以及「工时小计 / 工时合计」的公式。
 * 用代码重新画一遍永远会差一点，所以这里只做一件事：**打开管理员上传的原件，
 * 按表头找到该填的格子，把数字填进去**，其余一个字节都不动。
 *
 * 模板结构是扫描出来的，不写死行列：
 *   表头行   —— 同一行里既有「姓名」又有「考勤」
 *   日期列   —— 表头下一行里写着 1、2、3… 的那些列
 *   人员块   —— 「考勤」列写「出勤」的那一行 + 紧跟着写「备注」的行
 *   表格块   —— 标题行 → 签字栏，一页一组；人数超过一页容量时按最后一页克隆
 * 这样换一份版式不同的考勤表（列顺序、人员行数不同）也能直接用。
 */
import ExcelJS from 'exceljs';
import { ApiError } from './http';

/** exceljs 的 `load` 接受的二进制类型（与项目里的 Buffer 泛型不是同一份定义）。 */
type ExcelLoadInput = Parameters<ExcelJS.Xlsx['load']>[0];

/** 一个人在某个月的填表数据。数组下标 0 = 1 号。 */
export interface AttendanceExportPerson {
  name: string;
  idCard: string;
  position: string;
  /** 出勤行：当天考勤时长（小时），0 = 不填 */
  hours: readonly number[];
  /** 备注行：当天加班时长（小时），0 = 不填 */
  overtime: readonly number[];
}

export interface AttendanceExportSheet {
  /** YYYY-MM */
  month: string;
  people: readonly AttendanceExportPerson[];
  /**
   * 这张表的「工时合计」分母（小时）：上下班时间按月不同时，每个月折算工日的
   * 除数也不一样（8 月一天 9 小时、9 月一天 8 小时）。
   */
  dayDivisor?: number;
}

/** 渲染选项：模板填数时用得上的、由调用方按当前设置算好的参数。 */
export interface AttendanceRenderOptions {
  /**
   * 「工时合计」列的分母（小时）= 上午段 + 下午段。
   *
   * 模板里写着 9 是上一家用 07:00-11:30 + 13:00-17:30 排出来的，设置一改就过期。
   * 不传则沿用模板公式里的数字（保持老调用方的行为）。
   */
  dayDivisor?: number;
  /**
   * 每页最多几个人：一页只用前 N 个人员块，剩下的留空，多出来的人克隆新页。
   * 不传 / ≤0 = 按模板一页能放几个就放几个（不分页）。
   */
  pageSize?: number;
}

interface ColumnRoles {
  serial?: number;
  name?: number;
  position?: number;
  attendance: number;
  subtotal?: number;
  total?: number;
}

interface PersonBlock {
  /** 出勤行 */
  outRow: number;
  /** 备注行（身份证号写在这一行） */
  remarkRow: number;
}

interface SheetLayout {
  titleRow: number;
  headerRow: number;
  dayRow: number;
  columns: ColumnRoles;
  dayColumns: Array<{ day: number; column: number }>;
  blocks: PersonBlock[];
  startRow: number;
  endRow: number;
}

/**
 * 合计公式里的兜底除数：模板公式里读不出数、调用方也没给标准日工时的时候用它。
 * 正常导出会传设置算出来的「上午段 + 下午段」，一天几个小时就除以几。
 */
const DEFAULT_DAY_DIVISOR = 9;
/** 人数远超模板容量时的兜底：克隆页面上限，避免死循环。 */
const MAX_CLONED_PAGES = 20;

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

/** 去掉空白再比对表头，模板里「姓名 / 身份证号」是带换行的一个格子。 */
function label(cell: ExcelJS.Cell): string {
  return text(cell).replace(/\s+/g, '');
}

function columnName(index: number): string {
  let name = '';
  let value = index;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function columnIndex(name: string): number {
  let value = 0;
  for (const char of name) value = value * 26 + (char.charCodeAt(0) - 64);
  return value;
}

function parseRange(range: string): { top: number; left: number; bottom: number; right: number } | null {
  const match = range.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
  if (!match) return null;
  const [, left = 'A', top = '1', right = 'A', bottom = '1'] = match;
  return {
    top: Number(top),
    left: columnIndex(left),
    right: columnIndex(right),
    bottom: Number(bottom),
  };
}

/** 读一行里「自己的」单元格：合并区域的从属格会回指主格，扫表头时必须排掉。 */function rowLabels(worksheet: ExcelJS.Worksheet, row: number): string[] {
  const labels: string[] = [];
  worksheet.getRow(row).eachCell({ includeEmpty: false }, (cell) => {
    if (cell.master !== cell) return;
    labels.push(label(cell));
  });
  return labels;
}

/**
 * 一行是不是某个人的第一行（出勤行）。
 *
 * 认「出勤」两个字之外还认序号列的数字：模板被人工改过时，常常只剩序号、
 * 「出勤 / 备注」两个标签被删掉了 —— 那种行同样是人员块的开头，
 * 漏掉它会让整页的人错位一行。
 */
function isBlockStart(
  worksheet: ExcelJS.Worksheet,
  row: number,
  columns: Partial<ColumnRoles>,
): boolean {
  const attendanceCell = columns.attendance
    ? worksheet.getCell(row, columns.attendance)
    : null;
  const attendance = attendanceCell ? label(attendanceCell) : '';
  if (attendance === '出勤') return true;
  if (attendance === '备注') return false;

  if (!columns.serial) return false;
  const serial = worksheet.getCell(row, columns.serial);
  if (serial.master !== serial) return false;
  return typeof serial.value === 'number' && serial.value > 0;
}

/** 扫出工作表里所有表格块的位置与列角色。 */
function readLayouts(worksheet: ExcelJS.Worksheet): SheetLayout[] {
  const rowCount = worksheet.rowCount;
  const headerRows: number[] = [];
  for (let row = 1; row <= rowCount; row += 1) {
    const labels = rowLabels(worksheet, row);
    if (labels.some((item) => item.includes('姓名')) && labels.some((item) => item === '考勤')) {
      headerRows.push(row);
    }
  }

  const layouts: SheetLayout[] = [];
  headerRows.forEach((headerRow, index) => {
    const columns: Partial<ColumnRoles> = {};
    worksheet.getRow(headerRow).eachCell({ includeEmpty: false }, (cell, column) => {
      if (cell.master !== cell) return;
      const title = label(cell);
      if (title.includes('序号')) columns.serial = column;
      else if (title.includes('姓名')) columns.name = column;
      else if (title.includes('岗位')) columns.position = column;
      else if (title === '考勤') columns.attendance = column;
      else if (title.includes('工时小计')) columns.subtotal = column;
      else if (title.includes('工时合计')) columns.total = column;
    });
    if (!columns.attendance) return;

    const dayRow = headerRow + 1;
    const dayColumns: Array<{ day: number; column: number }> = [];
    worksheet.getRow(dayRow).eachCell({ includeEmpty: false }, (cell, column) => {
      const value = cell.value;
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 31) {
        dayColumns.push({ day: value, column });
      }
    });

    // 表头日期是合并格时按合并范围补日期列：第 n 列就是 n 号。
    if (dayColumns.length === 0) {
      const merges = worksheet.model.merges ?? [];
      const covering = merges
        .map((range) => parseRange(range))
        .find((range) => range && range.top <= headerRow && range.bottom >= headerRow);
      if (covering) {
        for (let column = covering.left; column <= covering.right; column += 1) {
          dayColumns.push({ day: column - covering.left + 1, column });
        }
      }
    }
    dayColumns.sort((left, right) => left.column - right.column);
    if (dayColumns.length === 0) return;

    const nextHeader = headerRows[index + 1];
    // 下一个表格块的标题行紧挨着它的表头，这里是它的上一行。
    const endRow = nextHeader ? Math.min(nextHeader - 2, rowCount) : rowCount;
    const blocks: PersonBlock[] = [];
    for (let row = dayRow + 1; row <= endRow; row += 1) {
      if (!isBlockStart(worksheet, row, columns)) continue;
      const remarkRow = row + 1;
      if (remarkRow > endRow) continue;
      // 下一行如果又是「出勤」，说明这一块没有备注行，跳过而不是把两行都当出勤。
      if (isBlockStart(worksheet, remarkRow, columns)) continue;
      blocks.push({ outRow: row, remarkRow });
    }

    layouts.push({
      titleRow: Math.max(headerRow - 1, 1),
      headerRow,
      dayRow,
      columns: columns as ColumnRoles,
      dayColumns,
      blocks,
      startRow: Math.max(headerRow - 1, 1),
      endRow,
    });
  });

  return layouts;
}

function styleOf(cell: ExcelJS.Cell): ExcelJS.Style {
  return JSON.parse(JSON.stringify(cell.style ?? {})) as ExcelJS.Style;
}

/** 公式整体下移若干行：SUM(E4:AI4) → SUM(E30:AI30)。 */
function shiftFormula(formula: string, delta: number): string {
  if (!delta) return formula;
  return formula.replace(/(\$?[A-Z]{1,3}\$?)(\d+)/g, (_match, col: string, row: string) => {
    return `${col}${Number(row) + delta}`;
  });
}

/**
 * 把合计公式里的「折工日除数」换掉：`ROUND((AJ4+AJ5)/9,2)` → `.../8,2`。
 *
 * 只换第一个除法：这类合计总是「两行小计相加 ÷ 一天几个小时」，除号前面是加和。
 * 模板里的 9 是上一家用 07:00-11:30 + 13:00-17:30 排出来的，设置改了就过期了，
 * 所以除数必须按当前设置现算，不能照着模板抄。
 */
function withDayDivisor(formula: string, divisor: number): string {
  return formula.replace(/\/(\d+(?:\.\d+)?)/, `/${divisor}`);
}

function formulaText(cell: ExcelJS.Cell): string | null {
  const value = cell.value;
  if (value === null || typeof value !== 'object') return null;
  const formula = value as ExcelJS.CellFormulaValue;
  if (typeof formula.formula === 'string' && formula.formula) return formula.formula;

  // 共享公式的「从属格」自己只存 { sharedFormula: 'AJ4', result }，没有 formula；
  // exceljs 的 `cell.formula` 会按主格把引用平移好再给你 —— 备注行的小计、合计
  // 全落在这种格子里，不认它就会读到 null，那两列就被清空了。
  const expanded = cell.formula;
  return typeof expanded === 'string' && expanded ? expanded : null;
}

function cloneValue(value: ExcelJS.CellValue, delta: number): ExcelJS.CellValue {
  if (value === null || typeof value !== 'object') return value;
  const formula = value as ExcelJS.CellFormulaValue;
  if (typeof formula.formula === 'string' && formula.formula) {
    return { formula: shiftFormula(formula.formula, delta) };
  }
  return value;
}

/**
 * 把整页（标题 → 签字栏）复制到表尾。
 *
 * 只往表尾追加：下方没有内容，合并不用整体下移，比插入行安全得多。
 */
function clonePage(worksheet: ExcelJS.Worksheet, layout: SheetLayout, startRow: number): void {
  const height = layout.endRow - layout.startRow + 1;
  const delta = startRow - layout.startRow;

  for (let offset = 0; offset < height; offset += 1) {
    const sourceRow = worksheet.getRow(layout.startRow + offset);
    const targetRow = worksheet.getRow(startRow + offset);
    if (sourceRow.height !== undefined) targetRow.height = sourceRow.height;
    sourceRow.eachCell({ includeEmpty: false }, (cell, column) => {
      const target = targetRow.getCell(column);
      target.value = cloneValue(cell.value, delta);
      target.style = styleOf(cell);
    });
  }

  const merges = [...(worksheet.model.merges ?? [])]
    .map((range) => parseRange(range))
    .filter((range): range is NonNullable<typeof range> => Boolean(range))
    .filter((range) => range.top >= layout.startRow && range.bottom <= layout.endRow);
  for (const range of merges) {
    const from = `${columnName(range.left)}${range.top + delta}`;
    const to = `${columnName(range.right)}${range.bottom + delta}`;
    worksheet.mergeCells(`${from}:${to}`);
  }
}

/** 标题里的年月跟着导出月份走：2026年10月 → 2026年9月。 */
function applyTitleDate(worksheet: ExcelJS.Worksheet, titleRow: number, year: number, month: number): void {
  worksheet.getRow(titleRow).eachCell({ includeEmpty: false }, (cell) => {
    const current = text(cell);
    if (!current) return;
    const replaced = current
      .replace(/(\d{4})\s*年\s*(\d{1,2})\s*月/g, `${year}年${month}月`)
      .replace(/(\d{4})\s*[-/.]\s*(\d{1,2})(?!\d)/g, `${year}-${String(month).padStart(2, '0')}`);
    if (replaced !== current) cell.value = replaced;
  });
}

/** 日期行只保留当月天数：2 月没有 29/30/31，那几列的表头要清空。 */
function applyDayNumbers(worksheet: ExcelJS.Worksheet, layout: SheetLayout, days: number): void {
  for (const { day, column } of layout.dayColumns) {
    const cell = worksheet.getCell(layout.dayRow, column);
    if (day <= days) cell.value = day;
    else cell.value = null;
  }
}

interface BlockPrototype {
  outRow: number;
  /** 出勤行「工时小计」公式原型 */
  subtotal: string | null;
  /** 备注行「工时小计」公式原型（加班合计），模板没有则为 null */
  remarkSubtotal: string | null;
  /** 出勤行「工时合计」公式原型 */
  total: string | null;
  /** 备注行「工时合计」公式原型，模板没有则为 null */
  remarkTotal: string | null;
  divisor: number;
  positionOnOut: boolean;
  positionOnRemark: boolean;
  /** 模板里「考勤」列写的两个标签；被人工删掉时按原型补回去 */
  outLabel: string;
  remarkLabel: string;
}

function readPrototype(worksheet: ExcelJS.Worksheet, layout: SheetLayout): BlockPrototype | null {
  const block = layout.blocks[0];
  if (!block) return null;
  const { columns } = layout;
  const subtotal = columns.subtotal
    ? formulaText(worksheet.getCell(block.outRow, columns.subtotal))
    : null;
  // 备注行也有「工时小计」：模板里它是加班合计（SUM 的那一行整体下移一行）。
  const remarkSubtotal = columns.subtotal
    ? formulaText(worksheet.getCell(block.remarkRow, columns.subtotal))
    : null;
  const total = columns.total ? formulaText(worksheet.getCell(block.outRow, columns.total)) : null;
  const remarkTotalCell = columns.total
    ? worksheet.getCell(block.remarkRow, columns.total)
    : null;
  // 合计列多半是「出勤 + 备注」两行合并的，备注那格不存值，别拿它当原型。
  const remarkTotal =
    remarkTotalCell && !isMergedSlave(remarkTotalCell) ? formulaText(remarkTotalCell) : null;
  const divisorMatch = total?.match(/\/\s*(\d+(?:\.\d+)?)/);
  const positionOnOut = columns.position
    ? Boolean(label(worksheet.getCell(block.outRow, columns.position)))
    : false;
  const positionOnRemark = columns.position
    ? Boolean(label(worksheet.getCell(block.remarkRow, columns.position)))
    : false;

  return {
    outRow: block.outRow,
    subtotal,
    remarkSubtotal,
    total,
    remarkTotal,
    divisor: divisorMatch ? Number(divisorMatch[1]) : DEFAULT_DAY_DIVISOR,
    positionOnOut,
    positionOnRemark,
    outLabel: label(worksheet.getCell(block.outRow, columns.attendance)),
    remarkLabel: label(worksheet.getCell(block.remarkRow, columns.attendance)),
  };
}

/**
 * 合并区域里只有主格存值，从属格写了也白写。
 *
 * 「工时合计」在模板里常常是跨「出勤 / 备注」两行合并的，备注那格就是这种从属格。
 */
function isMergedSlave(cell: ExcelJS.Cell): boolean {
  return Boolean(cell.isMerged) && cell.master.address !== cell.address;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 一个人员块清空：只清值，样式（边框/行高/字体）原样留着。 */
function clearBlock(
  worksheet: ExcelJS.Worksheet,
  layout: SheetLayout,
  block: PersonBlock,
): void {
  const { columns, dayColumns } = layout;
  const rows = [block.outRow, block.remarkRow];
  for (const row of rows) {
    if (columns.serial) worksheet.getCell(row, columns.serial).value = null;
    if (columns.name) worksheet.getCell(row, columns.name).value = null;
    if (columns.position) worksheet.getCell(row, columns.position).value = null;
    if (columns.subtotal) worksheet.getCell(row, columns.subtotal).value = null;
    if (columns.total) worksheet.getCell(row, columns.total).value = null;
    for (const { column } of dayColumns) worksheet.getCell(row, column).value = null;
  }
}

function writeBlock(
  worksheet: ExcelJS.Worksheet,
  layout: SheetLayout,
  prototype: BlockPrototype,
  block: PersonBlock,
  person: AttendanceExportPerson | undefined,
  serial: number,
  dayDivisor: number,
): void {
  clearBlock(worksheet, layout, block);
  if (!person) return;

  const { columns, dayColumns } = layout;
  const delta = block.outRow - prototype.outRow;

  // 「出勤 / 备注」标签按模板原型补齐：人工删掉标签的行也照样能对上。
  if (prototype.outLabel) {
    worksheet.getCell(block.outRow, columns.attendance).value = prototype.outLabel;
  }
  if (prototype.remarkLabel) {
    worksheet.getCell(block.remarkRow, columns.attendance).value = prototype.remarkLabel;
  }

  if (columns.serial) worksheet.getCell(block.outRow, columns.serial).value = serial;
  if (columns.name) {
    worksheet.getCell(block.outRow, columns.name).value = person.name;
    worksheet.getCell(block.remarkRow, columns.name).value = person.idCard;
  }
  if (columns.position && person.position) {
    if (prototype.positionOnOut) {
      worksheet.getCell(block.outRow, columns.position).value = person.position;
    }
    if (prototype.positionOnRemark) {
      worksheet.getCell(block.remarkRow, columns.position).value = person.position;
    }
  }

  let hoursTotal = 0;
  let overtimeTotal = 0;
  for (const { day, column } of dayColumns) {
    const hours = person.hours[day - 1] ?? 0;
    const overtime = person.overtime[day - 1] ?? 0;
    if (hours > 0) {
      worksheet.getCell(block.outRow, column).value = hours;
      hoursTotal += hours;
    }
    if (overtime > 0) {
      worksheet.getCell(block.remarkRow, column).value = overtime;
      overtimeTotal += overtime;
    }
  }

  if (columns.subtotal) {
    // 出勤行小计 = 当月工时；备注行小计 = 当月加班（模板里它同样是一列 SUM）。
    // 两块各写各的公式：照抄模板会带上原行号，必须按行偏移。
    const outSubtotal = prototype.subtotal
      ? { formula: shiftFormula(prototype.subtotal, delta), result: round2(hoursTotal) }
      : round2(hoursTotal);
    worksheet.getCell(block.outRow, columns.subtotal).value = outSubtotal;

    const remarkSubtotalCell = worksheet.getCell(block.remarkRow, columns.subtotal);
    if (!isMergedSlave(remarkSubtotalCell)) {
      remarkSubtotalCell.value = prototype.remarkSubtotal
        ? { formula: shiftFormula(prototype.remarkSubtotal, delta), result: round2(overtimeTotal) }
        : round2(overtimeTotal);
    }
  }
  if (columns.total && prototype.total) {
    // 分母是「一天几个小时」，由设置现算后传进来；模板里那个数字只是上一家的排版习惯。
    const totalResult = round2((hoursTotal + overtimeTotal) / dayDivisor);
    worksheet.getCell(block.outRow, columns.total).value = {
      formula: withDayDivisor(shiftFormula(prototype.total, delta), dayDivisor),
      result: totalResult,
    };
    // 备注行的合计引用的是同一个块的两行小计，值与出勤行一样；
    // 模板有它才写，没有就留空（有些表只在小计行写合计）。
    const remarkTotalCell = worksheet.getCell(block.remarkRow, columns.total);
    if (prototype.remarkTotal && !isMergedSlave(remarkTotalCell)) {
      remarkTotalCell.value = {
        formula: withDayDivisor(shiftFormula(prototype.remarkTotal, delta), dayDivisor),
        result: totalResult,
      };
    }
  }
}

/** 复制整个工作表：多个月导出时一个月一张 sheet，版式必须和模板一致。 */
function cloneWorksheet(
  workbook: ExcelJS.Workbook,
  source: ExcelJS.Worksheet,
  name: string,
): ExcelJS.Worksheet {
  const worksheet = workbook.addWorksheet(name, {
    properties: { ...source.properties },
    pageSetup: { ...source.pageSetup },
    headerFooter: { ...source.headerFooter },
    views: (source.views ?? []).map((view) => ({ ...view })),
  });

  source.columns.forEach((column, index) => {
    const target = worksheet.getColumn(index + 1);
    if (column.width !== undefined) target.width = column.width;
    if (column.hidden) target.hidden = true;
  });

  // 逐格复制，**包括没有值的格子**：模板里大片空白格是靠边框画出来的，
  // 只复制有值的格子会让整张表掉格线。
  const columnCount = Math.max(source.columnCount, 1);
  const rowCount = source.rowCount;
  for (let rowNumber = 1; rowNumber <= rowCount; rowNumber += 1) {
    const row = source.getRow(rowNumber);
    const target = worksheet.getRow(rowNumber);
    if (row.height !== undefined) target.height = row.height;
    if (row.hidden) target.hidden = true;
    for (let columnNumber = 1; columnNumber <= columnCount; columnNumber += 1) {
      const cell = row.getCell(columnNumber);
      const targetCell = target.getCell(columnNumber);
      // 合并区域的从属格会把主格的值再回读一遍，写回去会造出重叠的合并。
      if (cell.master === cell && cell.value !== null && cell.value !== undefined) {
        targetCell.value = cloneValue(cell.value, 0);
      }
      if (cell.style) targetCell.style = styleOf(cell);
    }
  }

  for (const range of source.model.merges ?? []) worksheet.mergeCells(range);
  return worksheet;
}

function sheetNameOf(month: string): string {
  const [year = '', monthPart = ''] = month.split('-');
  return `${year}年${Number(monthPart)}月`;
}

function fillSheet(
  worksheet: ExcelJS.Worksheet,
  sheet: AttendanceExportSheet,
  options: AttendanceRenderOptions,
): void {
  const [yearText = '', monthText = ''] = sheet.month.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const days = new Date(year, month, 0).getDate();

  let layouts = readLayouts(worksheet);
  if (layouts.length === 0) throw new ApiError('模板里没有找到可用的人员表，请换一份考勤表模板');

  // 顺序由调用方决定（导出时是管理员在「调整人员顺序」里排好的那一份），
  // 渲染层只管按数组顺序往下填，绝不再排一次 —— 一排序，手工调的顺序就废了。
  const people = [...sheet.people];

  // 「每页最多 N 人」：一页只用前 N 个块，剩下的留空；N 大于模板一页的块数时按模板来。
  const pageSize = normalizePageSize(options.pageSize);
  const blocksOf = (layout: SheetLayout): number =>
    pageSize > 0 ? Math.min(pageSize, layout.blocks.length) : layout.blocks.length;

  // 人数超过模板容量：按最后一页的版式往后克隆，宁可多一页也不丢人。
  let capacity = layouts.reduce((sum, layout) => sum + blocksOf(layout), 0);
  let nextRow = Math.max(worksheet.rowCount, ...layouts.map((layout) => layout.endRow)) + 1;
  for (let pages = 0; people.length > capacity && pages < MAX_CLONED_PAGES; pages += 1) {
    const last = layouts[layouts.length - 1]!;
    const height = last.endRow - last.startRow + 1;
    clonePage(worksheet, last, nextRow);
    nextRow += height;
    layouts = readLayouts(worksheet);
    capacity = layouts.reduce((sum, layout) => sum + blocksOf(layout), 0);
  }

  for (const layout of layouts) {
    applyTitleDate(worksheet, layout.titleRow, year, month);
    applyDayNumbers(worksheet, layout, days);
  }

  // 公式原型取每一页的第一个人员块；表格块之间列顺序可能不同，逐页取。
  let index = 0;
  for (const layout of layouts) {
    const prototype = readPrototype(worksheet, layout);
    if (!prototype) {
      for (const block of layout.blocks) clearBlock(worksheet, layout, block);
      continue;
    }
    // 一天几个小时优先按月取（不同月份作息不同），其次用整次导出的统一值，
    // 都没有才退回模板公式里的数字。
    const dayDivisor =
      normalizeDayDivisor(sheet.dayDivisor) ??
      normalizeDayDivisor(options.dayDivisor) ??
      prototype.divisor;
    layout.blocks.forEach((block, position) => {
      // 超出一页人数上限的块留空：空白行也保留，模板版式不能缺行。
      if (position >= blocksOf(layout)) {
        clearBlock(worksheet, layout, block);
        return;
      }
      const person = people[index];
      index += 1;
      writeBlock(worksheet, layout, prototype, block, person, index, dayDivisor);
    });
  }
}

/**
 * 每页人数：≤0 / 空 / 非数字 = 不分页（按模板一页能放几个就放几个）。
 * 上限 500 与工资导出同一个口径，再大就没有分页的意义了。
 */
function normalizePageSize(value: unknown): number {
  if (value === null || value === undefined || value === '') return -1;
  const size = Math.round(Number(value));
  if (!Number.isFinite(size) || size <= 0) return -1;
  return Math.min(500, size);
}

/**
 * 折工日的分母：上午段 + 下午段的小时数。
 *
 * 只接受正数：设置被改坏（0 或负数）时返回 null，让调用方退回模板里的除数，
 * 而不是把整列合计算成 Infinity。
 */
function normalizeDayDivisor(value: unknown): number | null {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  // 9.5 小时这种半点班次也要留得住，但不要 9.333333。
  return Math.round(num * 100) / 100;
}

/**
 * 用模板生成考勤工作簿：一个月一张 sheet，sheet 名写成「2026年9月」。
 *
 * 返回的是文件本身（Buffer），下载包装（base64 / 文件名）交给接口层。
 */
export async function renderAttendanceWorkbook(
  template: Buffer,
  sheets: readonly AttendanceExportSheet[],
  options: AttendanceRenderOptions = {},
): Promise<Buffer> {
  if (sheets.length === 0) throw new ApiError('请选择要导出的月份');

  const source = new ExcelJS.Workbook();
  try {
    // exceljs 自带的 @types/node 与项目的 Buffer 泛型定义不是同一份，按它的签名对齐。
    await source.xlsx.load(template as unknown as ExcelLoadInput);
  } catch {
    throw new ApiError('模板文件已损坏，请重新上传考勤表模板');
  }

  const master = source.worksheets.find((worksheet) => readLayouts(worksheet).length > 0);
  if (!master) {
    throw new ApiError('模板里没有「姓名」「考勤」表头，请上传分包考勤表模板');
  }

  const output = new ExcelJS.Workbook();
  output.creator = source.creator ?? 'Nomi Admin';
  output.lastModifiedBy = source.lastModifiedBy ?? output.creator;
  output.created = source.created ?? new Date();
  output.calcProperties.fullCalcOnLoad = true;

  for (const sheet of sheets) {
    const worksheet = cloneWorksheet(output, master, sheetNameOf(sheet.month));
    fillSheet(worksheet, sheet, options);
  }

  const buffer = await output.xlsx.writeBuffer();
  return Buffer.from(buffer as unknown as ArrayBuffer);
}
