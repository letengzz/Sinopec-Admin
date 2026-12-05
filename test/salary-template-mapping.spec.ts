/**
 * 模板「对应关系」的单测：
 *
 *   · 表头提取 —— 左侧列表里的文字必须和模板里一模一样（去空白），
 *     表头行不能被上面的大标题抢走；
 *   · 字段建议 —— 「身份证号码」要认成身份证，含糊的「账号」「备注」不许乱猜；
 *   · 按列号填表 —— 配过对应关系就不再看列名，列名写错也能填对；
 *   · 行数不够时按模板样式自动扩展，合计行顺延，绝不写到合计行上。
 */
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
  compileTemplateFormula,
  compileTemplateText,
  extractTemplateHeader,
  normalizeTemplateMapping,
  parseTemplateText,
  renderSalaryWorkbook,
  suggestTemplateField,
  type SalarySheetRow,
  type SalaryTemplateField,
  type TemplateFormulaContext,
} from '../server/utils/salary-sheet';

async function buildTemplate(header: string[], capacity: number, title?: string): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('工资表');
  if (title) sheet.addRow([title]);
  sheet.addRow(header);
  for (let index = 0; index < capacity; index += 1) sheet.addRow([]);
  sheet.addRow(['合计']);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function buildTemplateFromRows(rows: string[][]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('工资表');
  rows.forEach((cells) => sheet.addRow(cells));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function loadSheet(buffer: Buffer): Promise<ExcelJS.Worksheet> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as Parameters<ExcelJS.Xlsx['load']>[0]);
  return workbook.worksheets[0]!;
}

/** 单元格里的公式文本（exceljs 不带等号）；不是公式返回 null。 */
function cellFormula(cell: ExcelJS.Cell): string | null {
  const value = cell.value;
  if (!value || typeof value !== 'object' || !('formula' in value)) return null;
  const formula = (value as { formula?: unknown }).formula;
  return typeof formula === 'string' ? formula : null;
}

async function readBack(buffer: Buffer): Promise<string[][]> {  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as Parameters<ExcelJS.Xlsx['load']>[0]);
  const sheet = workbook.worksheets[0]!;
  const rows: string[][] = [];
  sheet.eachRow((row) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell) => {
      cells.push(cell.value === null || cell.value === undefined ? '' : String(cell.value));
    });
    rows.push(cells);
  });
  return rows;
}

/** 公式编译上下文：默认只有列字母占位，需要 {字段名} 的用例再传字段→列字母。 */
function formulaContext(
  rowNumber: number,
  columns: Partial<Record<SalaryTemplateField, string>> = {},
  values?: Partial<Record<SalaryTemplateField, string | number | null>>,
): TemplateFormulaContext {
  return {
    rowNumber,
    resolveField: (field) => columns[field] ?? null,
    ...(values
      ? { resolveFieldValue: (field: SalaryTemplateField) => values[field] ?? null }
      : {}),
  };
}

function person(overrides: Partial<SalarySheetRow> = {}): SalarySheetRow {  return {
    name: '张三',
    project: '石家庄炼化',
    position: '普工',
    attendanceSalary: 300,
    monthDays: 22,
    finalSalary: 6600,
    ...overrides,
  };
}

const HEADER = ['序号', '身份 证号码', '姓名', '手机号', '开户行名称', '工资银行账号', '银行行号'];

describe('extractTemplateHeader', () => {
  it('跳过上面的大标题，认出第二行是表头，并把文字原样提取出来', async () => {
    const template = await buildTemplate(HEADER, 2, '某项目 2026 年 11 月工资表');
    const header = await extractTemplateHeader(template);

    expect(header.headerRow).toBe(2);
    expect(header.columns.map((item) => item.column)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // 模板里写的是「身份 证号码」：显示前统一去掉空白，不然右边选了半天对不上。
    expect(header.columns.map((item) => item.label)).toEqual([
      '序号',
      '身份证号码',
      '姓名',
      '手机号',
      '开户行名称',
      '工资银行账号',
      '银行行号',
    ]);
  });

  it('说明行里关键词再多也不抢表头，认首个独立的「序号」行', async () => {
    const template = await buildTemplateFromRows([
      ['序号 姓名 工资 项目 部门 银行'],
      HEADER,
    ]);
    const header = await extractTemplateHeader(template);

    expect(header.headerRow).toBe(2);
    expect(header.columns.map((item) => item.label)).toEqual(HEADER.map((s) => s.replace(/\s+/g, '')));
  });

  it('模板里有多个「序号」行时取第一个', async () => {
    const template = await buildTemplateFromRows([
      ['某项目 8 月工资表'],
      ['序 号', '姓名'],
      ['序号', '身份证号码'],
    ]);
    const header = await extractTemplateHeader(template);

    expect(header.headerRow).toBe(2);
    expect(header.columns.map((item) => item.label)).toEqual(['序号', '姓名']);
  });

  it('只有一行标题、没有列名时报错，而不是把标题切成列', async () => {
    await expect(buildTemplate(['某项目 8 月表'], 1).then(extractTemplateHeader)).rejects.toThrow(
      /没找到表头行/u,
    );
  });
});

describe('suggestTemplateField', () => {
  it('常见列名能猜对', () => {
    expect(suggestTemplateField('身份证号码')).toBe('idCard');
    expect(suggestTemplateField('姓名')).toBe('name');
    expect(suggestTemplateField('联系电话')).toBe('mobile');
    expect(suggestTemplateField('开户银行')).toBe('bankName');
    expect(suggestTemplateField('工资银行账号')).toBe('bankAccount');
    expect(suggestTemplateField('银行行号')).toBe('bankCode');
    expect(suggestTemplateField('岗位')).toBe('position');
    expect(suggestTemplateField('出勤天数')).toBe('monthDays');
    expect(suggestTemplateField('考勤工资')).toBe('attendanceSalary');
    expect(suggestTemplateField('扣除工资')).toBe('deductionSalary');
    expect(suggestTemplateField('扣款')).toBe('deductionSalary');
  });

  it('序号类列名建议成自增编号，备注这类列仍留给人工选', () => {
    expect(suggestTemplateField('序号')).toBe('serialNumber');
    expect(suggestTemplateField('自增编号')).toBe('serialNumber');
    expect(suggestTemplateField('序 号')).toBe('serialNumber');
    expect(suggestTemplateField('备注')).toBeNull();
    expect(suggestTemplateField('')).toBeNull();
  });

  it('最终工资认成考勤最终工资，实际工资不猜', () => {
    expect(suggestTemplateField('考勤最终工资')).toBe('finalSalary');
    expect(suggestTemplateField('实发工资')).toBe('finalSalary');
    expect(suggestTemplateField('实际最终工资')).toBeNull();
  });
});

describe('normalizeTemplateMapping', () => {
  it('只留下合法列号与白名单字段', () => {
    const mapping = normalizeTemplateMapping({
      headerRow: 2,
      columns: {
        1: 'serialNumber',
        2: 'idCard',
        3: 'name',
        abc: 'name',
        0: 'name',
        4: 'unknown',
        5: 42,
        6: 'finalSalary',
      },
    });
    expect(mapping).toEqual({
      headerRow: 2,
      columns: { 1: 'serialNumber', 2: 'idCard', 3: 'name', 6: 'finalSalary' },
    });
  });

  it('表头行不合法 / 一列都没配时返回 null', () => {
    expect(normalizeTemplateMapping({ headerRow: 0, columns: { 1: 'name' } })).toBeNull();
    expect(normalizeTemplateMapping({ headerRow: 2, columns: {} })).toBeNull();
    expect(normalizeTemplateMapping(null)).toBeNull();
  });

  it('公式列去掉开头的等号后原样保留，占位符写坏的整列丢弃', () => {
    const mapping = normalizeTemplateMapping({
      headerRow: 1,
      columns: {
        1: 'name',
        5: { formula: '=ROUND({I}*{J},0)' },
        6: { formula: '{I}+{J' },
        7: { formula: 42 },
        8: 'notAField',
      },
    });
    expect(mapping).toEqual({
      headerRow: 1,
      columns: { 1: 'name', 5: { formula: 'ROUND({I}*{J},0)' } },
    });
  });

  it('占位符按行号展开，也能引用字段所在的列', () => {
    expect(compileTemplateFormula('ROUND({I}*{J},0)', formulaContext(30))).toBe('ROUND(I30*J30,0)');
    expect(
      compileTemplateFormula('ROUND({I}*{J},0)-{扣除工资}', formulaContext(30, { deductionSalary: 'K' })),
    ).toBe('ROUND(I30*J30,0)-K30');
  });

  it('条件算不出来时才退回 IF：else 省略时假分支为 0，接在公式后面自动用 + 连接', () => {
    expect(
      compileTemplateFormula('ROUND({I}*{J},0){if(扣除工资>0){-{扣除工资}}}', formulaContext(30, {
        deductionSalary: 'K',
      })),
    ).toBe('ROUND(I30*J30,0)+IF(K30>0,-K30,0)');
    expect(
      compileTemplateFormula('{if(扣除工资>0){-{扣除工资}}else{-1}}', formulaContext(30, {
        deductionSalary: 'K',
      })),
    ).toBe('IF(K30>0,-K30,-1)');
  });

  it('字段名带单位也认：扣除工资（元/月）按扣除工资那一列展开', () => {
    // 表头 / 下拉里常写成「扣除工资（元/月）」，照抄进公式不该报「无法识别」。
    expect(
      compileTemplateFormula('{扣除工资（元/月）}', formulaContext(30, { deductionSalary: 'K' })),
    ).toBe('K30');
    expect(
      compileTemplateFormula('{Deduction (per month)}', formulaContext(30, { deductionSalary: 'K' })),
    ).toBe('K30');
  });

  it('if 在导出时就判好：只写成立的那一边，格子里看不到 IF', () => {
    // 字段没配列：直接把这个人的数值代进去。
    expect(
      compileTemplateFormula(
        'ROUND({I}*{J},0){if(扣除工资>0){-{扣除工资}}}',
        formulaContext(2, {}, { deductionSalary: 200 }),
      ),
    ).toBe('ROUND(I2*J2,0)-200');
    // 配了列就写列引用，公式在 Excel 里还能跟着改，但同样不带 IF。
    expect(
      compileTemplateFormula(
        'ROUND({I}*{J},0){if(扣除工资>0){-{扣除工资}}}',
        formulaContext(2, { deductionSalary: 'K' }, { deductionSalary: 200 }),
      ),
    ).toBe('ROUND(I2*J2,0)-K2');
    // 条件不成立：整段不写，别留个 +0。
    expect(
      compileTemplateFormula(
        'ROUND({I}*{J},0){if(扣除工资>0){-{扣除工资}}}',
        formulaContext(2, { deductionSalary: 'K' }, { deductionSalary: null }),
      ),
    ).toBe('ROUND(I2*J2,0)');
    // 扣款为负数时加括号，免得拼出 `--200` 这种 Excel 认不出的写法。
    expect(compileTemplateFormula('ROUND({I}*{J},0)-{扣除工资}', formulaContext(2, {}, {
      deductionSalary: -200,
    }))).toBe('ROUND(I2*J2,0)-(-200)');
    // 条件算不出来（引用的是单元格）时才退回 IF。
    expect(
      compileTemplateFormula('{if({I}>0){-1}else{0}}', formulaContext(2)),
    ).toBe('IF(I2>0,-1,0)');
  });

  it('引用了没配列的字段、又没有行数据可代时给出明确错误，而不是写出一份坏公式', () => {
    expect(() => compileTemplateFormula('{扣除工资}', formulaContext(2))).toThrow(/还没给这个字段选一列/u);
  });

  it('文本列（不带 =）原样保留，写法不合法的一列丢掉', () => {
    const mapping = normalizeTemplateMapping({
      headerRow: 1,
      columns: {
        1: 'name',
        3: { text: '你好' },
        4: { text: '{你好{5}}' },
        5: { text: '{不认识}' },
        6: { formula: '=ROUND({I}*{J},0)' },
      },
    });
    expect(mapping).toEqual({
      headerRow: 1,
      columns: {
        1: 'name',
        3: { text: '你好' },
        4: { text: '你好{5}' },
        6: { formula: 'ROUND({I}*{J},0)' },
      },
    });
  });
});

describe('parseTemplateText / compileTemplateText', () => {
  it('普通文字每行都填，花括号里的行数只控制填几行', () => {
    expect(parseTemplateText('你好')).toEqual({ text: '你好', rowLimit: null });
    expect(parseTemplateText('{你好{5}}')).toEqual({ text: '你好', rowLimit: 5 });
    expect(parseTemplateText('你好{3}')).toEqual({ text: '你好', rowLimit: 3 });
  });

  it('{字段名} 留着按人替换，写错的占位、0 行、空文本都判不合法', () => {
    expect(parseTemplateText('{姓名}的考勤')?.text).toBe('{姓名}的考勤');
    expect(parseTemplateText('{不认识}')).toBeNull();
    expect(parseTemplateText('{你好{0}}')).toBeNull();
    expect(parseTemplateText('   ')).toBeNull();
    expect(parseTemplateText('{你好{5}')).toBeNull();
  });

  it('文本里的字段占位换成这个人的值', () => {
    const spec = parseTemplateText('{姓名}-{考勤工日}天');
    expect(spec).not.toBeNull();
    expect(compileTemplateText(spec!, person({ monthDays: 22 }), 0)).toBe('张三-22天');
  });
});

describe('renderSalaryWorkbook（按对应关系填）', () => {
  it('不看列名，按配置的列号填；没配的列保持原样', async () => {
    // 这份模板的列名全是系统不认识的写法，只能靠人工对应关系。
    const template = await buildTemplate(
      ['证照编号', '人员', '联系方式', '收款卡', '天数'],
      2,
      '工资表',
    );
    const buffer = await renderSalaryWorkbook(
      template,
      [
        person({ idCard: '130102199001011234', mobile: '13800001111', bankAccount: '6222021234', monthDays: 21.5 }),
        person({ name: '李四', idCard: '', mobile: '', bankAccount: '', monthDays: 0 }),
      ],
      {
        mapping: {
          headerRow: 2,
          columns: { 1: 'idCard', 2: 'name', 3: 'mobile', 4: 'bankAccount', 5: 'monthDays' },
        },
      },
    );
    const rows = await readBack(buffer);

    expect(rows[2]).toEqual(['130102199001011234', '张三', '13800001111', '6222021234', '21.5']);
    // 没填身份证 / 手机的人写空串，不是 undefined 或 0
    expect(rows[3]).toEqual(['', '李四', '', '', '0']);
  });

  it('自增编号按导出顺序从 1 递增，考勤最终工资按列填数', async () => {
    const template = await buildTemplate(['序号', '姓名', '最终工资'], 2, '工资表');
    const buffer = await renderSalaryWorkbook(
      template,
      [person(), person({ name: '李四', finalSalary: 0 })],
      {
        mapping: {
          headerRow: 2,
          columns: { 1: 'serialNumber', 2: 'name', 3: 'finalSalary' },
        },
      },
    );
    const rows = await readBack(buffer);

    expect(rows[2]).toEqual(['1', '张三', '6600']);
    expect(rows[3]).toEqual(['2', '李四', '0']);
  });

  it('模板行数不够时按最后一行数据行的样式扩展，合计行顺延', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('工资表');
    sheet.addRow(['序号', '姓名', '考勤最终工资', '备注一', '备注二']);
    const dataRow = sheet.addRow(['', '', '', '', '']);
    // 数据行里的横向合并也要跟着复制，不能只有边框一样。
    sheet.mergeCells(dataRow.number, 4, dataRow.number, 5);
    dataRow.height = 30;
    dataRow.eachCell({ includeEmpty: true }, (cell) => {
      cell.style = {
        font: { bold: true },
        alignment: { horizontal: 'center' },
        border: {
          top: { style: 'thin' },
          bottom: { style: 'thin' },
          left: { style: 'thin' },
          right: { style: 'thin' },
        },
      };
    });
    sheet.addRow(['合计', '', '', '', '']);
    const template = Buffer.from(await workbook.xlsx.writeBuffer());

    const buffer = await renderSalaryWorkbook(
      template,
      [person(), person({ name: '李四', finalSalary: 7200 }), person({ name: '王五', finalSalary: 0 })],
      {
        mapping: {
          headerRow: 1,
          columns: { 1: 'serialNumber', 2: 'name', 3: 'finalSalary' },
        },
      },
    );
    const rows = await readBack(buffer);

    expect(rows.slice(1, 4).map((cells) => cells.slice(0, 3))).toEqual([
      ['1', '张三', '6600'],
      ['2', '李四', '7200'],
      ['3', '王五', '0'],
    ]);
    // 原来的合计行被推到第 5 行，没有被人名盖掉。
    expect(rows[4]?.[0]).toBe('合计');

    const result = new ExcelJS.Workbook();
    await result.xlsx.load(buffer as Parameters<ExcelJS.Xlsx['load']>[0]);
    const resultSheet = result.worksheets[0]!;
    for (const number of [2, 3, 4]) {
      const row = resultSheet.getRow(number);
      expect(row.height).toBe(30);
      expect(row.getCell(1).font?.bold).toBe(true);
      expect(row.getCell(1).alignment?.horizontal).toBe('center');
      expect(row.getCell(1).border?.top?.style).toBe('thin');
    }
    expect(resultSheet.model.merges).toContain('D2:E2');
    expect(resultSheet.model.merges).toContain('D3:E3');
    expect(resultSheet.model.merges).toContain('D4:E4');
  });

  it('考勤最终工资是公式时，把扣除工资减在公式末尾', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('工资表');
    sheet.addRow(['序号', '姓名', '考勤工资', '考勤工时', '考勤最终工资', '扣除工资']);
    sheet.addRow(['', '', '', '', { formula: 'ROUND(C2*D2,0)', result: 0 }, '']);
    sheet.addRow(['合计']);
    const template = Buffer.from(await workbook.xlsx.writeBuffer());

    const buffer = await renderSalaryWorkbook(
      template,
      [
        person({ finalSalary: 6100, deductionSalary: 500 }),
        person({ name: '李四', finalSalary: 6600, deductionSalary: null }),
      ],
      {
        mapping: {
          headerRow: 1,
          columns: {
            1: 'serialNumber',
            2: 'name',
            3: 'attendanceSalary',
            4: 'monthDays',
            // 5 故意不配：模板里的公式要留着，只在末尾补扣除工资。
            6: 'deductionSalary',
          },
        },
      },
    );

    const result = new ExcelJS.Workbook();
    await result.xlsx.load(buffer as Parameters<ExcelJS.Xlsx['load']>[0]);
    const resultSheet = result.worksheets[0]!;
    const formulaAt = (row: number, column: number): string => {
      const value = resultSheet.getRow(row).getCell(column).value;
      return value && typeof value === 'object' && 'formula' in value
        ? String((value as { formula?: unknown }).formula ?? '')
        : '';
    };

    expect(formulaAt(2, 5)).toBe('ROUND(C2*D2,0)-F2');
    // 没有扣除工资的人不加：公式保持模板原样。
    expect(formulaAt(3, 5)).toBe('ROUND(C3*D3,0)');
    // 缓存值写的是扣完的数，打开就能看到 6100 而不是先显示 0。
    const cell = resultSheet.getRow(2).getCell(5).value as { result?: number };
    expect(cell.result).toBe(6100);
  });

  it('公式里引用没配列的字段，按每个人的数值直接代进去，if 也不留给 Excel', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('工资表');
    sheet.addRow(['序号', '姓名', '考勤工资', '考勤工时', '实发合计', '扣款']);
    sheet.addRow(['', '', '', '', '', '']);
    sheet.addRow(['合计']);
    const template = Buffer.from(await workbook.xlsx.writeBuffer());

    const buffer = await renderSalaryWorkbook(
      template,
      [
        person({ attendanceSalary: 200, monthDays: 20, deductionSalary: 300 }),
        person({ name: '李四', attendanceSalary: 180, monthDays: 21, deductionSalary: null }),
      ],
      {
        mapping: {
          headerRow: 1,
          columns: {
            1: 'serialNumber',
            2: 'name',
            3: 'attendanceSalary',
            4: 'monthDays',
            // 扣除工资故意不占列：公式里照样能引用，按人代入数值。
            5: { formula: '=ROUND({C}*{D},0){if(扣除工资>0){-{扣除工资}}}' },
            // 整条算下来就是个数的，直接写数值。
            6: { formula: '={if(扣除工资>0){-{扣除工资}}}' },
          },
        },
      },
    );

    const result = new ExcelJS.Workbook();
    await result.xlsx.load(buffer as Parameters<ExcelJS.Xlsx['load']>[0]);
    const resultSheet = result.worksheets[0]!;
    const formulaAt = (row: number, column: number): string => {
      const value = resultSheet.getRow(row).getCell(column).value;
      return value && typeof value === 'object' && 'formula' in value
        ? String((value as { formula?: unknown }).formula ?? '')
        : '';
    };
    const valueAt = (row: number, column: number): unknown =>
      resultSheet.getRow(row).getCell(column).value;

    expect(formulaAt(2, 5)).toBe('ROUND(C2*D2,0)-300');
    // 没填扣除工资的人：条件不成立，整段不写。
    expect(formulaAt(3, 5)).toBe('ROUND(C3*D3,0)');
    // 自己写了公式的列不再自动补「- 扣除工资」。
    expect(formulaAt(2, 5)).not.toContain('E2');
    // 只剩一个结果时写数值，格子里不是 `=-300` 这样的公式。
    expect(valueAt(2, 6)).toBe(-300);
    expect(valueAt(3, 6)).toBe(0);
    expect(formulaAt(3, 6)).toBe('');
  });

  it('扩展行时公式按行号改写：相对行跟着走，绝对行保持不动', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('工资表');
    sheet.addRow(['序号', '姓名', '考勤最终工资', '核算', '绝对引用']);
    sheet.addRow([
      '',
      '',
      '',
      { formula: 'ROUND(I2*J2,0)', result: 0 },
      { formula: 'ROUND($I$2*J2,0)', result: 0 },
    ]);
    sheet.addRow(['合计', '', '', '', '']);
    const template = Buffer.from(await workbook.xlsx.writeBuffer());

    const buffer = await renderSalaryWorkbook(
      template,
      [person(), person({ name: '李四' }), person({ name: '王五' })],
      {
        mapping: {
          headerRow: 1,
          columns: { 1: 'serialNumber', 2: 'name', 3: 'finalSalary' },
        },
      },
    );
    const result = new ExcelJS.Workbook();
    await result.xlsx.load(buffer as Parameters<ExcelJS.Xlsx['load']>[0]);
    const resultSheet = result.worksheets[0]!;
    const formulaAt = (row: number, column: number): string => {
      const value = resultSheet.getRow(row).getCell(column).value;
      return value && typeof value === 'object' && 'formula' in value
        ? String((value as { formula?: unknown }).formula ?? '')
        : '';
    };

    expect(formulaAt(2, 4)).toBe('ROUND(I2*J2,0)');
    expect(formulaAt(3, 4)).toBe('ROUND(I3*J3,0)');
    expect(formulaAt(4, 4)).toBe('ROUND(I4*J4,0)');
    // 绝对行引用不随复制往下走。
    expect(formulaAt(2, 5)).toBe('ROUND($I$2*J2,0)');
    expect(formulaAt(3, 5)).toBe('ROUND($I$2*J3,0)');
    expect(formulaAt(4, 5)).toBe('ROUND($I$2*J4,0)');
    // 合计行顺延，没被人名盖掉。
    expect(resultSheet.getRow(5).getCell(1).value).toBe('合计');
  });

  it('序号占两行：两行都写序号时，数据从第三行开始、不盖到表头', async () => {
    const template = await buildTemplateFromRows([
      ['序号', '姓名'],
      ['序号', '姓名'],
      [],
      ['合计', ''],
    ]);
    const buffer = await renderSalaryWorkbook(
      template,
      [person(), person({ name: '李四', finalSalary: 7200 })],
      { mapping: { headerRow: 1, columns: { 1: 'serialNumber', 2: 'name' } } },
    );
    const rows = await readBack(buffer);

    expect(rows[0]).toEqual(['序号', '姓名']);
    expect(rows[1]).toEqual(['序号', '姓名']);
    expect(rows[2]).toEqual(['1', '张三']);
    expect(rows[3]).toEqual(['2', '李四']);
  });

  it('序号单元格跨两行合并时，数据从合并区下方开始', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('工资表');
    sheet.addRow(['序号', '姓名']);
    sheet.addRow(['', '']);
    sheet.addRow(['', '']);
    sheet.addRow(['合计', '']);
    sheet.mergeCells('A1:A2');
    const template = Buffer.from(await workbook.xlsx.writeBuffer());

    const buffer = await renderSalaryWorkbook(template, [person()], {
      mapping: { headerRow: 1, columns: { 1: 'serialNumber', 2: 'name' } },
    });
    const rows = await readBack(buffer);

    expect(rows[0]).toEqual(['序号', '姓名']);
    expect(rows[2]).toEqual(['1', '张三']);
    expect(rows[3]?.[0]).toBe('合计');
  });

  it('合计行的 SUM 公式随扩行扩展到最后一行数据，区间外引用不动', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('工资表');
    sheet.addRow(['序号', '姓名', '考勤最终工资']);
    sheet.addRow(['', '', '']);
    sheet.addRow(['', '', '']);
    sheet.addRow([
      '合计',
      { formula: 'SUM(C2:C3)', result: 0 },
      { formula: 'ROUND(SUM(C2:C3)/2,0)', result: 0 },
    ]);
    const template = Buffer.from(await workbook.xlsx.writeBuffer());

    const buffer = await renderSalaryWorkbook(
      template,
      [person(), person({ name: '李四' }), person({ name: '王五' }), person({ name: '赵六' })],
      {
        mapping: {
          headerRow: 1,
          columns: { 1: 'serialNumber', 2: 'name', 3: 'finalSalary' },
        },
      },
    );
    const result = new ExcelJS.Workbook();
    await result.xlsx.load(buffer as Parameters<ExcelJS.Xlsx['load']>[0]);
    const resultSheet = result.worksheets[0]!;
    const formulaAt = (row: number, column: number): string => {
      const value = resultSheet.getRow(row).getCell(column).value;
      return value && typeof value === 'object' && 'formula' in value
        ? String((value as { formula?: unknown }).formula ?? '')
        : '';
    };

    // 4 人填满第 2~5 行，合计行顺延到第 6 行，SUM 区间扩到 C5。
    expect(resultSheet.getRow(6).getCell(1).value).toBe('合计');
    expect(formulaAt(6, 2)).toBe('SUM(C2:C5)');
    expect(formulaAt(6, 3)).toBe('ROUND(SUM(C2:C5)/2,0)');
  });

  it('模板导出分页：勾小计时每段后插样式一致的小计行', async () => {
    const template = await buildTemplate(['姓名', '考勤最终工资'], 4);
    const buffer = await renderSalaryWorkbook(template, [person(), person({ name: '李四' }), person({ name: '王五' })], {
      mapping: { headerRow: 1, columns: { 1: 'name', 2: 'finalSalary' } },
      paging: { pageSize: 2, summaryEnabled: true, summaryFields: ['finalSalary'] },
    });
    const rows = await readBack(buffer);
    // 表头 + 张三 + 李四 + 小计 + 王五
    expect(rows[3]?.[0]).toBe('小计（2 人）');
    expect(rows[3]?.[1]).toBe('13200');
    expect(rows[4]?.[0]).toBe('王五');
  });

  it('模板导出分页：不勾小计时按每页条数加打印分页符', async () => {
    const template = await buildTemplate(['姓名', '考勤最终工资'], 4);
    const buffer = await renderSalaryWorkbook(template, [person(), person({ name: '李四' }), person({ name: '王五' })], {
      mapping: { headerRow: 1, columns: { 1: 'name', 2: 'finalSalary' } },
      paging: { pageSize: 2, summaryEnabled: false, summaryFields: [] },
    });
    // ExcelJS 加载时不还原 rowBreaks，直接查 xlsx 里的 XML。
    const zip = await JSZip.loadAsync(buffer);
    const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
    expect(xml).toContain('<rowBreaks');
    expect(xml).toContain('id="3"');
    const rows = await readBack(buffer);
    // 模板原有合计行仍在（buildTemplate 留了 4 行 + 合计），没有多插行。
    expect(rows[4]?.[0]).toBe('合计');
  });

  it('公式列按数据所在行展开，模板里没填人的空行不写公式', async () => {
    const template = await buildTemplate(['序号', '姓名', '天数', '日工资', '合计'], 4);
    const buffer = await renderSalaryWorkbook(
      template,
      [
        person({ monthDays: 21, attendanceSalary: 300 }),
        person({ name: '李四', monthDays: 22, attendanceSalary: 320 }),
      ],
      {
        mapping: {
          headerRow: 1,
          columns: {
            1: 'serialNumber',
            2: 'name',
            3: 'monthDays',
            4: 'attendanceSalary',
            5: { formula: '=ROUND({C}*{D},0)' },
          },
        },
      },
    );
    const sheet = await loadSheet(buffer);

    // 数据从第 2 行开始：公式里的 {C}/{D} 换成这一行的 C2/C3…
    expect(cellFormula(sheet.getCell('E2'))).toBe('ROUND(C2*D2,0)');
    expect(cellFormula(sheet.getCell('E3'))).toBe('ROUND(C3*D3,0)');
    // 模板还有两行空数据位；没人就不该冒出公式 —— 只为导出的人逐行生成。
    expect(cellFormula(sheet.getCell('E4'))).toBeNull();
    expect(cellFormula(sheet.getCell('E5'))).toBeNull();
  });

  it('公式列写了「考勤最终工资」也不自动再减扣除工资，按管理员的公式为准', async () => {
    const template = await buildTemplate(['姓名', '天数', '日工资', '考勤最终工资', '扣除工资'], 1);
    const buffer = await renderSalaryWorkbook(
      template,
      [person({ monthDays: 21, attendanceSalary: 300, deductionSalary: 200 })],
      {
        mapping: {
          headerRow: 1,
          columns: {
            1: 'name',
            2: 'monthDays',
            3: 'attendanceSalary',
            4: { formula: '=ROUND({C}*{D},0)' },
            5: 'deductionSalary',
          },
        },
      },
    );
    const sheet = await loadSheet(buffer);

    expect(cellFormula(sheet.getCell('D2'))).toBe('ROUND(C2*D2,0)');
  });

  it('公式可以按字段名引用同行的列，if 在导出时判好只留成立的那一边', async () => {
    const template = await buildTemplate(['姓名', '天数', '日工资', '考勤最终工资', '扣除工资'], 1);
    const buffer = await renderSalaryWorkbook(
      template,
      [person({ monthDays: 21, attendanceSalary: 300, deductionSalary: 200 })],
      {
        mapping: {
          headerRow: 1,
          columns: {
            1: 'name',
            2: 'monthDays',
            3: 'attendanceSalary',
            4: { formula: '=ROUND({日工资}*{天数},0){if(扣除工资>0){-{扣除工资}}}' },
            5: 'deductionSalary',
          },
        },
      },
    );
    const sheet = await loadSheet(buffer);

    // 字段名换成它配的那一列：日工资 C、天数 B、扣除工资 E；这一行扣了 200，写 -E2，
    // Excel 里看不到 IF。
    expect(cellFormula(sheet.getCell('D2'))).toBe('ROUND(C2*B2,0)-E2');
  });

  it('文本列每行都填这段文字，{字段名} 按人替换', async () => {
    const template = await buildTemplate(['序号', '姓名', '备注'], 2);
    const buffer = await renderSalaryWorkbook(
      template,
      [person(), person({ name: '李四' })],
      {
        mapping: {
          headerRow: 1,
          columns: { 1: 'serialNumber', 2: 'name', 3: { text: '{姓名}的考勤' } },
        },
      },
    );
    const rows = await readBack(buffer);

    expect(rows[1]).toEqual(['1', '张三', '张三的考勤']);
    expect(rows[2]).toEqual(['2', '李四', '李四的考勤']);
  });

  it('{你好{5}} 只填前 5 行，第 6 个人那行留空', async () => {
    const template = await buildTemplate(['序号', '姓名', '备注'], 6);
    const buffer = await renderSalaryWorkbook(
      template,
      Array.from({ length: 6 }, (_, index) => person({ name: `人${index + 1}` })),
      {
        mapping: {
          headerRow: 1,
          columns: { 1: 'serialNumber', 2: 'name', 3: { text: '{你好{5}}' } },
        },
      },
    );
    const sheet = await loadSheet(buffer);

    // 数据从第 2 行起：第 5 个人（第 6 行）还在 5 行以内，第 6 个人（第 7 行）就留空。
    expect(sheet.getCell('C6').value).toBe('你好');
    expect(sheet.getCell('C7').value).toBeNull();
    expect(sheet.getCell('B7').value).toBe('人6');
  });

  it('= 开头才写公式，不带 = 按文本写进格子', async () => {
    const template = await buildTemplate(['序号', '姓名', '备注', '结果'], 1);
    const buffer = await renderSalaryWorkbook(template, [person()], {
      mapping: {
        headerRow: 1,
        columns: {
          1: 'serialNumber',
          2: 'name',
          3: { text: '你好' },
          4: { formula: '=1+1' },
        },
      },
    });
    const sheet = await loadSheet(buffer);

    expect(sheet.getCell('C2').value).toBe('你好');
    expect(cellFormula(sheet.getCell('D2'))).toBe('1+1');
  });

  it('没传 mapping 时仍走表头自动识别，老模板不受影响', async () => {
    const template = await buildTemplate(['姓名', '考勤工资'], 2);
    const buffer = await renderSalaryWorkbook(template, [person()]);
    const rows = await readBack(buffer);
    expect(rows[1]).toEqual(['张三', '300']);
  });
});
