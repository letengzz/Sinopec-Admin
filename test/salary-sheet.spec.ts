/**
 * 工资模板填充的单测：
 *
 *   · 按表头找列（不依赖列顺序），列名带空格/换行也能认出来；
 *   · 姓名列遇到「合计」行就停，行数不够时按模板样式扩展、合计行顺延；
 *   · 未定薪留空（不是 0）—— 导出的表交上去就会被当成「这个月工资 0 元」。
 */
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { renderSalaryWorkbook, type SalarySheetRow } from '../server/utils/salary-sheet';

async function buildTemplate(
  header: string[],
  capacity: number,
  title = '某项目 2026 年 11 月工资表',
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('工资表');
  sheet.addRow([title]);
  sheet.addRow(header);
  for (let index = 0; index < capacity; index += 1) sheet.addRow([]);
  sheet.addRow(['合计']);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function readBack(buffer: Buffer): Promise<string[][]> {
  const workbook = new ExcelJS.Workbook();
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

function person(overrides: Partial<SalarySheetRow> = {}): SalarySheetRow {
  return {
    name: '张三',
    project: '石家庄炼化',
    position: '普工',
    attendanceSalary: 300,
    monthDays: 22,
    finalSalary: 6600,
    ...overrides,
  };
}

describe('renderSalaryWorkbook', () => {
  it('按表头填「扣除工资」列：扣款与日薪分列，不会被当成日薪或最终工资', async () => {
    const template = await buildTemplate(
      ['姓名', '考勤工资', '扣除工资', '考勤最终工资', '考勤工时'],
      1,
    );
    const buffer = await renderSalaryWorkbook(template, [
      person({ deductionSalary: 500, finalSalary: 6100 }),
    ]);
    const rows = await readBack(buffer);

    expect(rows[2]).toEqual(['张三', '300', '500', '6100', '22']);
  });

  it('按表头填数：列顺序打乱也能对上，未定薪的金额留空', async () => {
    const template = await buildTemplate(['职位', '姓名', '最终工资', '考勤工时', '考勤工资'], 2);
    const buffer = await renderSalaryWorkbook(template, [
      person(),
      person({ name: '李四', attendanceSalary: null, finalSalary: null, monthDays: 0 }),
    ]);
    const rows = await readBack(buffer);

    expect(rows[2]).toEqual(['普工', '张三', '6600', '22', '300']);
    // 空值写进去是空字符串，不是 0
    expect(rows[3]).toEqual(['普工', '李四', '', '0', '']);
  });

  it('「是否发薪」按标记写已发放 / 未发放', async () => {
    const template = await buildTemplate(['姓名', '是否发薪', '最终工资'], 2);
    const buffer = await renderSalaryWorkbook(template, [
      person({ paid: true }),
      person({ name: '李四', paid: false, finalSalary: null }),
    ]);
    const rows = await readBack(buffer);
    expect(rows[2]).toEqual(['张三', '已发放', '6600']);
    expect(rows[3]).toEqual(['李四', '未发放', '']);
  });

  it('实际工资 / 实际最终工资 / 差价各自落到对的列，不会互相抢', async () => {
    // 注意「实际工资」里也有「工资」、「实际最终工资」里也有「最终工资」：
    // 匹配顺序写反的话，这三列会全被当成最终工资。
    const template = await buildTemplate(
      ['姓名', '差价', '实际最终工资', '最终工资', '实际工资', '考勤工资'],
      1,
    );
    const buffer = await renderSalaryWorkbook(template, [
      person({ actualSalary: 290, actualFinalSalary: 6380, diff: -220 }),
    ]);
    const rows = await readBack(buffer);
    expect(rows[2]).toEqual(['张三', '-220', '6380', '6600', '290', '300']);
  });

  it('没填实际工资时，模板里那三列留空（不是 0）', async () => {
    const template = await buildTemplate(['姓名', '实际工资', '实际最终工资', '差价'], 1);
    const buffer = await renderSalaryWorkbook(template, [person()]);
    const rows = await readBack(buffer);
    expect(rows[2]).toEqual(['张三', '', '', '']);
  });

  it('表头带空格或换行也能认出来', async () => {
    const template = await buildTemplate(['姓 名', '考 勤 工 时', '实发工资'], 1);
    const buffer = await renderSalaryWorkbook(template, [person()]);
    const rows = await readBack(buffer);
    expect(rows[2]).toEqual(['张三', '22', '6600']);
  });

  it('模板行数不够时自动扩展，不把人写到「合计」上', async () => {
    const template = await buildTemplate(['姓名', '最终工资'], 1);
    const buffer = await renderSalaryWorkbook(template, [
      person(),
      person({ name: '李四', finalSalary: 7200 }),
    ]);
    const rows = await readBack(buffer);

    expect(rows.slice(2, 4)).toEqual([
      ['张三', '6600'],
      ['李四', '7200'],
    ]);
    expect(rows[4]).toEqual(['合计']);
  });

  it('导出时表头年月自动跟随筛选月份，数字日期的日按目标月份收口', async () => {
    const template = await buildTemplate(
      ['姓名', '考勤工资'],
      1,
      '某项目 2026 年 11 月工资表（截至 2026-11-31） / 11 月',
    );
    const buffer = await renderSalaryWorkbook(template, [person()], { month: '2026-12' });
    const rows = await readBack(buffer);

    expect(rows[0]?.[0]).toBe('某项目 2026年12月工资表（截至 2026-12-31） / 12月');
  });

  it('没有可识别的表头时直接报错，提示该写哪些列名', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sheet1');
    sheet.addRow(['甲', '乙']);
    const template = Buffer.from(await workbook.xlsx.writeBuffer());
    await expect(renderSalaryWorkbook(template, [person()])).rejects.toThrow(/表头行/);
  });
});
