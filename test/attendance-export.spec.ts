/**
 * 分包考勤表模板渲染。
 *
 * 这里全部用「自己拼出来的模板」验证，不依赖仓库里那份具体的表格文件：
 * 模板是管理员上传的、随时会换版式，要钉死的是**识别规则**（按表头列名找列、
 * 按出勤/备注找人员块、按原有公式算小计合计），而不是某一份文件的行号。
 */
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { renderAttendanceWorkbook } from '../server/utils/attendance-sheet';

const DAYS = 31;

/** 一页模板：标题 + 表头 + 2 个人员块 + 签字行。列顺序刻意打乱，验证按列名找列。 */
async function buildTemplate(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('10月份');

  sheet.getCell('A1').value = '某公司-某项目部-2026年10月打卡考勤表';
  sheet.mergeCells('A1:AK1');

  // 表头：考勤在「姓名」左边，工时合计在工时小计左边，故意不合常规顺序。
  sheet.getCell('A2').value = '序号';
  sheet.getCell('B2').value = '考勤';
  sheet.getCell('C2').value = '姓名/身份证号';
  sheet.getCell('D2').value = '岗位';
  sheet.getCell('E2').value = '日期(单位:小时)';
  sheet.mergeCells(`E2:AI2`);
  sheet.getCell('AJ2').value = '工时合计';
  sheet.getCell('AK2').value = '工时小计';
  sheet.getCell('AL2').value = '本人签字';

  for (let day = 1; day <= DAYS; day += 1) {
    const cell = sheet.getCell(3, 4 + day);
    cell.value = day;
    cell.style = { alignment: { horizontal: 'center' } };
  }

  const writeBlock = (row: number, name: string, idCard: string): void => {
    sheet.getCell(`A${row}`).value = row === 4 ? 1 : 2;
    sheet.getCell(`B${row}`).value = '出勤';
    sheet.getCell(`C${row}`).value = name;
    sheet.getCell(`D${row}`).value = '架设';
    sheet.getCell(`B${row + 1}`).value = '备注';
    sheet.getCell(`C${row + 1}`).value = idCard;
    sheet.getCell(`D${row + 1}`).value = '架设';
    // 真实模板里出勤行和备注行都有小计 / 合计：备注行那两列算的是加班。
    sheet.getCell(`AK${row}`).value = { formula: `SUM(E${row}:AI${row})` };
    sheet.getCell(`AJ${row}`).value = { formula: `ROUND((AK${row}+AK${row + 1})/9,2)` };
    sheet.getCell(`AK${row + 1}`).value = { formula: `SUM(E${row + 1}:AI${row + 1})` };
    sheet.getCell(`AJ${row + 1}`).value = { formula: `ROUND((AK${row}+AK${row + 1})/9,2)` };
    // 单元格样式（边框）—— 空白的日期格也要保住，导出的表才不会掉格线。
    for (let day = 1; day <= DAYS; day += 1) {
      for (const target of [`${row}`, `${row + 1}`]) {
        sheet.getCell(Number(target), 4 + day).style = { border: { top: { style: 'thin' } } };
      }
    }
  };

  writeBlock(4, '张三', '370101199001011234');
  writeBlock(6, '李四', '370101199002022345');

  sheet.mergeCells('A8:AK8');
  sheet.getCell('A8').value = '分包单位项目负责人签字：                  日期：';

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

interface RenderPerson {
  name: string;
  idCard: string;
  position: string;
  hours: number[];
  overtime: number[];
}

function makePerson(index: number, monthDays: number): RenderPerson {
  return {
    name: `工人${index}`,
    idCard: `3701011990010${String(index).padStart(4, '0')}`,
    position: '架设',
    hours: Array.from({ length: monthDays }, (_, day) => (day === 0 ? 0 : 9)),
    overtime: Array.from({ length: monthDays }, (_, day) => (day === 2 ? 2 : 0)),
  };
}

async function render(
  sheets: Parameters<typeof renderAttendanceWorkbook>[1],
  options?: Parameters<typeof renderAttendanceWorkbook>[2],
) {
  const buffer = await renderAttendanceWorkbook(await buildTemplate(), sheets, options);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  return workbook;
}

function cellFormula(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value && typeof value === 'object' && 'formula' in value) return String(value.formula);
  return '';
}

describe('分包考勤表模板渲染', () => {
  it('按表头列名找列，把工时填进出勤行、加班填进备注行', async () => {
    const workbook = await render([
      { month: '2026-09', people: [makePerson(1, 30), makePerson(2, 30)] },
    ]);
    const sheet = workbook.getWorksheet('2026年9月');
    expect(sheet).toBeTruthy();

    // 姓名列是 C，工号/身份证在下一行；考勤列在 B。
    expect(sheet!.getCell('C4').value).toBe('工人1');
    expect(sheet!.getCell('C5').value).toBe('37010119900100001');
    expect(sheet!.getCell('B4').value).toBe('出勤');
    expect(sheet!.getCell('B5').value).toBe('备注');
    expect(sheet!.getCell('D4').value).toBe('架设');

    // 1 号没工时（0 = 不填），2 号 9 小时，3 号加班 2 小时。
    expect(sheet!.getCell('E4').value).toBeNull();
    expect(sheet!.getCell('F4').value).toBe(9);
    expect(sheet!.getCell('G5').value).toBe(2);
  });

  it('小计 / 合计沿用模板公式，并按各自行号重写', async () => {
    const workbook = await render([
      { month: '2026-09', people: [makePerson(1, 30), makePerson(2, 30)] },
    ]);
    const sheet = workbook.getWorksheet('2026年9月')!;

    expect(cellFormula(sheet.getCell('AK4'))).toBe('SUM(E4:AI4)');
    expect(cellFormula(sheet.getCell('AJ4'))).toBe('ROUND((AK4+AK5)/9,2)');
    // 第二个人员块整体下移两行，公式引用必须跟着走。
    expect(cellFormula(sheet.getCell('AK6'))).toBe('SUM(E6:AI6)');
    expect(cellFormula(sheet.getCell('AJ6'))).toBe('ROUND((AK6+AK7)/9,2)');
  });

  it('备注行（加班）的小计 / 合计也照模板公式写，不能只填出勤行', async () => {
    const workbook = await render([
      { month: '2026-09', people: [makePerson(1, 30), makePerson(2, 30)] },
    ]);
    const sheet = workbook.getWorksheet('2026年9月')!;

    // 备注行小计 = 当月加班合计，公式同样按 SUM 写、按行偏移。
    expect(cellFormula(sheet.getCell('AK5'))).toBe('SUM(E5:AI5)');
    expect(sheet.getCell('AK5').value).toMatchObject({ result: 2 });
    expect(cellFormula(sheet.getCell('AK7'))).toBe('SUM(E7:AI7)');

    // 合计两行是同一个数（出勤小计 + 备注小计）÷ 9。
    expect(cellFormula(sheet.getCell('AJ5'))).toBe('ROUND((AK4+AK5)/9,2)');
    expect(sheet.getCell('AJ5').value).toMatchObject({ result: 29.22 });
  });

  it('整月没加班时备注行不填日期格，小计公式照样在', async () => {
    const noOvertime = { ...makePerson(1, 30), overtime: Array.from({ length: 30 }, () => 0) };
    const workbook = await render([{ month: '2026-09', people: [noOvertime] }]);
    const sheet = workbook.getWorksheet('2026年9月')!;

    // 加班为 0 的日子留空（和工时 0 一样），别在备注行铺一排 0。
    for (const column of [5, 6, 7, 8]) {
      expect(sheet.getCell(5, column).value).toBeNull();
    }
    // 但小计列必须还是公式，否则 Excel 里那一列就断了。
    expect(cellFormula(sheet.getCell('AK5'))).toBe('SUM(E5:AI5)');
  });

  it('标题年月跟着导出月份改，日期列只留当月天数', async () => {
    const workbook = await render([{ month: '2026-02', people: [makePerson(1, 28)] }]);
    const sheet = workbook.getWorksheet('2026年2月')!;

    expect(sheet.getCell('A1').value).toBe('某公司-某项目部-2026年2月打卡考勤表');
    expect(sheet.getCell(3, 4 + 28).value).toBe(28);
    // 2 月没有 29/30/31，多出来的日期列要清空。
    expect(sheet.getCell(3, 4 + 29).value).toBeNull();
    expect(sheet.getCell(3, 4 + 31).value).toBeNull();
  });

  it('人数超过模板容量时按页克隆，不丢人', async () => {
    const people = Array.from({ length: 3 }, (_, index) => makePerson(index + 1, 30));
    const workbook = await render([{ month: '2026-09', people }]);
    const sheet = workbook.getWorksheet('2026年9月')!;

    // 原模板一页 2 个人，第三个人应该落在克隆出来的第二页里。
    const names: string[] = [];
    let cloneRow = 0;
    sheet.eachRow((row, rowNumber) => {
      const value = row.getCell(3).value;
      if (typeof value === 'string' && value.startsWith('工人')) names.push(value);
      if (value === '工人3') cloneRow = rowNumber;
    });
    expect(names).toEqual(['工人1', '工人2', '工人3']);

    // 克隆页从第 9 行开始：标题 → 表头 → 日期 → 人员块。
    expect(cloneRow).toBe(12);
    expect(cellFormula(sheet.getCell(`AK${cloneRow}`))).toBe(`SUM(E${cloneRow}:AI${cloneRow})`);
    expect(sheet.getCell('A9').value).toBe('某公司-某项目部-2026年9月打卡考勤表');
  });

  it('设置每页人数后，一页只排这么多人，超出的克隆新页', async () => {
    const people = Array.from({ length: 3 }, (_, index) => makePerson(index + 1, 30));
    const workbook = await render([{ month: '2026-09', people }], { pageSize: 1 });
    const sheet = workbook.getWorksheet('2026年9月')!;

    // 模板一页有 2 个人员块，但设置为每页 1 人：第二块留空，下一个人另起一页。
    expect(sheet.getCell('C4').value).toBe('工人1');
    expect(sheet.getCell('C6').value).toBeNull();
    expect(sheet.getCell('C12').value).toBe('工人2');
    expect(sheet.getCell('C14').value).toBeNull();
    expect(sheet.getCell('C20').value).toBe('工人3');
  });

  it('每页人数填 -1 时沿用模板一页的块数', async () => {
    const people = Array.from({ length: 3 }, (_, index) => makePerson(index + 1, 30));
    const workbook = await render([{ month: '2026-09', people }], { pageSize: -1 });
    const sheet = workbook.getWorksheet('2026年9月')!;

    expect(sheet.getCell('C4').value).toBe('工人1');
    expect(sheet.getCell('C6').value).toBe('工人2');
    expect(sheet.getCell('C12').value).toBe('工人3');
  });

  it('多选月份导出多张 sheet，名字写清年月', async () => {
    const workbook = await render([
      { month: '2026-09', people: [makePerson(1, 30)] },
      { month: '2026-10', people: [makePerson(2, 31)] },
    ]);
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual(['2026年9月', '2026年10月']);
    expect(workbook.getWorksheet('2026年10月')!.getCell('C4').value).toBe('工人2');
  });

  it('工时合计的分母按设置现算：传 8 小时就除以 8，不照抄模板里的 9', async () => {
    const workbook = await render([{ month: '2026-09', people: [makePerson(1, 30)] }], {
      dayDivisor: 8,
    });
    const sheet = workbook.getWorksheet('2026年9月')!;

    // 29 天 × 9 小时 + 2 小时加班 = 263，263 ÷ 8 = 32.875 → 32.88
    expect(cellFormula(sheet.getCell('AJ4'))).toBe('ROUND((AK4+AK5)/8,2)');
    expect(sheet.getCell('AJ4').value).toMatchObject({ result: 32.88 });
    // 备注行若有合计公式，分母也要一起换。
    expect(cellFormula(sheet.getCell('AJ5'))).toBe('ROUND((AK4+AK5)/8,2)');
  });

  it('半点班次（9.5 小时）也写得进去', async () => {
    const workbook = await render([{ month: '2026-09', people: [makePerson(1, 30)] }], {
      dayDivisor: 9.5,
    });
    expect(cellFormula(workbook.getWorksheet('2026年9月')!.getCell('AJ4'))).toBe(
      'ROUND((AK4+AK5)/9.5,2)',
    );
  });

  it('没给分母 / 给了非法值时沿用模板里的数字', async () => {
    const noOption = await render([{ month: '2026-09', people: [makePerson(1, 30)] }]);
    expect(cellFormula(noOption.getWorksheet('2026年9月')!.getCell('AJ4'))).toBe(
      'ROUND((AK4+AK5)/9,2)',
    );

    const zero = await render([{ month: '2026-09', people: [makePerson(1, 30)] }], {
      dayDivisor: 0,
    });
    expect(cellFormula(zero.getWorksheet('2026年9月')!.getCell('AJ4'))).toBe(
      'ROUND((AK4+AK5)/9,2)',
    );
  });

  it('多个月分母可以不一样：8 月按 9 小时、9 月按 8 小时折工日', async () => {
    const workbook = await render([
      { month: '2026-08', people: [makePerson(1, 31)], dayDivisor: 9 },
      { month: '2026-09', people: [makePerson(2, 30)], dayDivisor: 8 },
    ]);

    expect(cellFormula(workbook.getWorksheet('2026年8月')!.getCell('AJ4'))).toBe(
      'ROUND((AK4+AK5)/9,2)',
    );
    expect(cellFormula(workbook.getWorksheet('2026年9月')!.getCell('AJ4'))).toBe(
      'ROUND((AK4+AK5)/8,2)',
    );
  });

  it('模板没有姓名/考勤表头时给人话，而不是生成一张空表', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('随便').getCell('A1').value = '不是考勤表';
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(
      renderAttendanceWorkbook(buffer, [{ month: '2026-09', people: [makePerson(1, 30)] }]),
    ).rejects.toThrow('模板里没有「姓名」「考勤」表头');
  });
});
