/**
 * 工资表服务里两段纯逻辑的单测：
 *
 *   · `normalizeSalaryQuery` —— 列表接口会被翻页 / 筛选随便打，脏参数必须退化成默认，
 *     而不是 400 让页面白屏；
 *   · `buildSalaryExportFile` —— 导出的表头、金额、定薪状态是财务直接拿去用的，
 *     写错一列比报错更难发现。
 */
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import {
  buildSalaryExportFile,
  computeFinalSalary,
  computeGrossFinalSalary,
  computeMonthDays,
  computeWageDiff,
  filterExportableSalaryRows,
  MAX_PAGE_LIMIT,
  NO_PAGINATION_LIMIT,
  normalizeSalaryExportPaging,
  normalizeSalaryQuery,
  normalizeWageField,
  resolveSalaryWindow,
  saveSalaryWages,
  type SalaryRow,
} from '../server/utils/auth/salary-service';
import { DEFAULT_ATTENDANCE_RULES } from '../server/utils/auth/attendance-rule-settings';
import type { AdminContext } from '../server/utils/auth/rbac';

function row(overrides: Partial<SalaryRow> = {}): SalaryRow {
  return {
    id: 1,
    nickname: '张三',
    departmentName: '技术中心',
    position: '工程师',
    attendanceSalary: 300,
    actualSalary: null,
    deductionSalary: null,
    monthHours: 176,
    monthDays: 22,
    finalSalary: 6600,
    actualFinalSalary: null,
    diff: null,
    paid: false,
    resignDate: '',
    status: 'enable',
    ...overrides,
  };
}

function readSheet(buffer: Buffer): unknown[][] {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]!]!;
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, blankrows: false, defval: '' });
}

describe('normalizeSalaryQuery', () => {
  it('什么都没传时给一套可直接执行的默认值：当月 + 默认判定规则', () => {
    const query = normalizeSalaryQuery(undefined);
    expect(query).toMatchObject({ page: 1, limit: 10, keyword: '', departmentId: 0, state: '' });
    expect(query.month).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
    expect(query.settings.rules).toHaveLength(4);
  });

  it('页码 / 每页条数夹到合法区间，避免负数算出负 OFFSET', () => {
    expect(normalizeSalaryQuery({ page: -3, limit: 0 }).page).toBe(1);
    expect(normalizeSalaryQuery({ page: '7', limit: '50' })).toMatchObject({ page: 7, limit: 50 });
    expect(normalizeSalaryQuery({ limit: 9999 }).limit).toBe(MAX_PAGE_LIMIT);
  });

  it('limit = -1 表示不分页：负数一律当哨兵值，别被夹成 1 条', () => {
    expect(normalizeSalaryQuery({ limit: -1 }).limit).toBe(NO_PAGINATION_LIMIT);
    // 手滑成 -5 也是「不分页」的意图，不能当成每页 5 条。
    expect(normalizeSalaryQuery({ limit: '-5' }).limit).toBe(NO_PAGINATION_LIMIT);
  });

  it('关键字去空格，部门 id 非数字退回 0', () => {
    expect(normalizeSalaryQuery({ keyword: '  张三  ' }).keyword).toBe('张三');
    expect(normalizeSalaryQuery({ departmentId: 'abc' }).departmentId).toBe(0);
    expect(normalizeSalaryQuery({ departmentId: 12 }).departmentId).toBe(12);
  });

  it('定薪状态只认 set / unset，其余一律当作不限', () => {
    expect(normalizeSalaryQuery({ state: 'set' }).state).toBe('set');
    expect(normalizeSalaryQuery({ state: 'unset' }).state).toBe('unset');
    expect(normalizeSalaryQuery({ state: 'all' }).state).toBe('');
    expect(normalizeSalaryQuery({ state: 1 }).state).toBe('');
  });

  it('月份只认 YYYY-MM，脏值退回当月', () => {
    expect(normalizeSalaryQuery({ month: '2026-11' }).month).toBe('2026-11');
    expect(normalizeSalaryQuery({ month: '2026-13' }).month).toMatch(/^\d{4}-\d{2}$/);
    expect(normalizeSalaryQuery({ month: '2026-13' }).month).not.toBe('2026-13');
  });

  it('设置可以是 JSON 字符串：解析失败按默认值，不抛错', () => {
    const custom = {
      ...DEFAULT_ATTENDANCE_RULES,
      rules: [{ time: '07:00', late: 5, early: 5 }, ...DEFAULT_ATTENDANCE_RULES.rules.slice(1)],
    };
    expect(normalizeSalaryQuery({ settings: JSON.stringify(custom) }).settings.rules[0]).toEqual({
      time: '07:00',
      late: 5,
      early: 5,
    });
    expect(normalizeSalaryQuery({ settings: '{oops' }).settings).toEqual(DEFAULT_ATTENDANCE_RULES);
  });
});

describe('resolveSalaryWindow', () => {
  it('普通分页按页码算 OFFSET', () => {
    expect(resolveSalaryWindow(1, 20, 5000)).toEqual({ limit: 20, offset: 0 });
    expect(resolveSalaryWindow(3, 20, 5000)).toEqual({ limit: 20, offset: 40 });
    // 脏页码不能算出负 OFFSET。
    expect(resolveSalaryWindow(0, 20, 5000)).toEqual({ limit: 20, offset: 0 });
  });

  it('limit = -1 不分页：从 0 开始取到上限，页码不再参与', () => {
    expect(resolveSalaryWindow(1, NO_PAGINATION_LIMIT, 5000)).toEqual({ limit: 5000, offset: 0 });
    // 停在第 3 页时改成不分页也是从头取，不会漏掉前两页。
    expect(resolveSalaryWindow(3, NO_PAGINATION_LIMIT, 5000)).toEqual({ limit: 5000, offset: 0 });
  });
});

describe('computeMonthDays', () => {
  it('工时折成工日：176h ÷ 8h = 22 天', () => {
    expect(computeMonthDays(176, 8)).toBe(22);
  });

  it('半天就是 0.5 天：4h ÷ 8h = 0.5', () => {
    expect(computeMonthDays(4, 8)).toBe(0.5);
  });

  it('除不尽保留两位：7h ÷ 8h = 0.88', () => {
    expect(computeMonthDays(7, 8)).toBe(0.88);
  });

  it('设置被改坏（0 / 负数）时给 0，不算出 Infinity', () => {
    expect(computeMonthDays(176, 0)).toBe(0);
    expect(computeMonthDays(176, -1)).toBe(0);
    expect(computeMonthDays(0, 8)).toBe(0);
  });
});

describe('computeFinalSalary', () => {
  it('考勤工时（天）× 考勤日工资：22 × 300 = 6600', () => {
    expect(computeFinalSalary(22, 300)).toBe(6600);
  });

  it('半天就是半天：0.5 × 300 = 150', () => {
    expect(computeFinalSalary(0.5, 300)).toBe(150);
  });

  it('没定薪返回 null（不是 0）：0 元和「还没谈」是两件事', () => {
    expect(computeFinalSalary(22, null)).toBeNull();
  });

  it('没有工时就是 0 元，小数保留两位', () => {
    expect(computeFinalSalary(0, 300)).toBe(0);
    expect(computeFinalSalary(0.88, 300)).toBe(264);
  });

  it('扣除工资按月固定扣：22 × 300 − 500 = 6100', () => {
    expect(computeFinalSalary(22, 300, 500)).toBe(6100);
    expect(computeGrossFinalSalary(22, 300)).toBe(6600);
  });

  it('不传扣除时与不扣一致；null / 非数字也按不扣处理', () => {
    expect(computeFinalSalary(22, 300)).toBe(6600);
    expect(computeFinalSalary(22, 300, null)).toBe(6600);
    expect(computeFinalSalary(22, 300, Number.NaN)).toBe(6600);
  });

  it('工资不够扣时按 0 计，不出现负数工资', () => {
    expect(computeFinalSalary(1, 100, 500)).toBe(0);
    expect(computeFinalSalary(22, 300, 99999)).toBe(0);
  });

  it('没定薪返回 null，扣了也一样：没工资可扣', () => {
    expect(computeFinalSalary(22, null, 500)).toBeNull();
  });
});

describe('computeWageDiff', () => {
  it('差价 =（实际日薪 − 考勤日薪）× 工时（天）：22 × (290 − 300) = -220', () => {
    expect(computeWageDiff(22, 290, 300)).toBe(-220);
    expect(computeWageDiff(22, 320, 300)).toBe(440);
  });

  it('两种工资一样就是 0：不是 null，正好说明「不用补」', () => {
    expect(computeWageDiff(22, 300, 300)).toBe(0);
  });

  it('缺一个日薪返回 null：只有一个数不叫差价，别拿 0 冒充一样多', () => {
    expect(computeWageDiff(22, null, 300)).toBeNull();
    expect(computeWageDiff(22, 290, null)).toBeNull();
  });

  it('没有工时就是 0 差价，不会算出 NaN', () => {
    expect(computeWageDiff(0, 290, 300)).toBe(0);
    expect(computeWageDiff(Number.NaN, 290, 300)).toBe(0);
  });
});

describe('filterExportableSalaryRows', () => {
  it('考勤工时为 0 的人不参与导出，列表数据本身不受影响', () => {
    const rows = [
      row({ id: 1, nickname: '出勤', monthDays: 22 }),
      row({ id: 2, nickname: '没出勤', monthDays: 0 }),
      row({ id: 3, nickname: '半天', monthDays: 0.5 }),
    ];
    expect(filterExportableSalaryRows(rows).map((item) => item.nickname)).toEqual(['出勤', '半天']);
    expect(rows).toHaveLength(3);
  });
});

describe('buildSalaryExportFile', () => {
  it('表头齐全，且不含账号、银行卡、身份证这类字段', () => {
    const rows = readSheet(buildSalaryExportFile([row()], { operator: 'a', exportedAt: 'now', traceId: 't', month: '2026-11' }));
    expect(rows[0]).toEqual([
      '月份',
      '姓名',
      '项目',
      '职位',
      '考勤工资',
      '考勤工时（天）',
      '考勤最终工资',
      '是否发薪',
      '定薪状态',
      '账号状态',
    ]);
    const columns = rows[0] as string[];
    for (const forbidden of ['账号', '实际工资', '银行', '身份证', '卡号']) {
      expect(columns).not.toContain(forbidden);
    }
  });

  it('有人填了实际工资才多「实际最终工资 / 差价」两列，整表没人填就不出现', () => {
    const plain = readSheet(buildSalaryExportFile([row()]))[0] as string[];
    expect(plain).not.toContain('实际最终工资');
    expect(plain).not.toContain('差价');

    const withActual = readSheet(
      buildSalaryExportFile([
        row({ actualSalary: 290, actualFinalSalary: 6380, diff: -220 }),
      ]),
    );
    expect(withActual[0]).toEqual([
      '月份',
      '姓名',
      '项目',
      '职位',
      '考勤工资',
      '考勤工时（天）',
      '考勤最终工资',
      '实际最终工资',
      '差价',
      '是否发薪',
      '定薪状态',
      '账号状态',
    ]);
    // 金额是数字，且差价保留负号 —— 财务要拿它去减。
    expect(withActual[1]?.slice(7, 9)).toEqual([6380, -220]);
  });

  it('有人填了扣除工资才多「扣除工资」列，插在考勤工资右边', () => {
    const plain = readSheet(buildSalaryExportFile([row()]))[0] as string[];
    expect(plain).not.toContain('扣除工资（元/月）');

    const withDeduction = readSheet(
      buildSalaryExportFile([row({ deductionSalary: 500, finalSalary: 6100 })]),
    );
    expect(withDeduction[0]).toEqual([
      '月份',
      '姓名',
      '项目',
      '职位',
      '考勤工资',
      '扣除工资（元/月）',
      '考勤工时（天）',
      '考勤最终工资',
      '是否发薪',
      '定薪状态',
      '账号状态',
    ]);
    // 扣除额与扣后的最终工资都是数字，财务能直接求和（中间隔了一列考勤工时）。
    expect(withDeduction[1]?.[5]).toBe(500);
    expect(withDeduction[1]?.[7]).toBe(6100);
  });

  it('金额写成数字：导出的人直接求和，不用先「转为数值」', () => {
    const rows = readSheet(
      buildSalaryExportFile([row()], { operator: 'a', exportedAt: 'now', traceId: 't', month: '2026-11' }),
    );
    expect(rows[1]).toEqual([
      '2026-11',
      '张三',
      '技术中心',
      '工程师',
      300,
      22,
      6600,
      '未发放',
      '已定薪',
      '启用',
    ]);
  });

  it('已发放写在表里：财务拿到表能直接看出这个月发没发', () => {
    const rows = readSheet(buildSalaryExportFile([row({ paid: true })]));
    expect(rows[1]?.[7]).toBe('已发放');
  });

  it('未定薪留空而不是 0：0 元和「还没谈」是两件事', () => {
    const rows = readSheet(
      buildSalaryExportFile([row({ attendanceSalary: null, actualSalary: null, finalSalary: null })]),
    );
    expect(rows[1]?.[4]).toBe('');
    expect(rows[1]?.[6]).toBe('');
    expect(rows[1]?.[8]).toBe('未定薪');
  });

  it('只填了其中一个也算已定薪', () => {
    const rows = readSheet(buildSalaryExportFile([row({ attendanceSalary: null, actualSalary: 300 })]));
    // 有实际工资时多两列，定薪状态被挤到第 10 列（下标 10）。
    expect(rows[1]?.at(-2)).toBe('已定薪');
  });

  it('停用账号在表里写明「停用」，不要只剩一个 status 码', () => {
    const rows = readSheet(buildSalaryExportFile([row({ status: 'disable' })]));
    expect(rows[1]?.[9]).toBe('停用');
  });

  it('导出分页：勾小计时每段后插小计行，只求这一段、按勾选的列', () => {
    const three = [
      row({ id: 1, nickname: '甲', monthDays: 10, finalSalary: 3000 }),
      row({ id: 2, nickname: '乙', monthDays: 12, finalSalary: 3600 }),
      row({ id: 3, nickname: '丙', monthDays: 8, finalSalary: 2400 }),
    ];
    const sheet = readSheet(
      buildSalaryExportFile(three, undefined, {
        pageSize: 2,
        summaryEnabled: true,
        summaryFields: ['monthDays', 'finalSalary'],
      }),
    );
    // 表头 + 甲 + 乙 + 小计 + 丙
    expect(sheet[1]?.[1]).toBe('甲');
    expect(sheet[2]?.[1]).toBe('乙');
    expect(sheet[3]?.[0]).toBe('小计（2 人）');
    expect(sheet[3]?.[5]).toBe(22); // 考勤工时（天）
    expect(sheet[3]?.[6]).toBe(6600); // 考勤最终工资
    expect(sheet[4]?.[1]).toBe('丙');
  });

  it('导出分页：不勾小计时每段后插可见的页码分隔行', () => {
    const three = [row(), row({ id: 2 }), row({ id: 3 })];
    const sheet = readSheet(
      buildSalaryExportFile(three, undefined, {
        pageSize: 2,
        summaryEnabled: false,
        summaryFields: [],
      }),
    );
    expect(sheet[3]?.[0]).toBe('—— 第 1 页 ——');
    expect(sheet[4]?.[1]).toBe('张三'); // 分隔行后是第三个人
  });

  it('导出分页：-1 不分段时整表连续，不插任何分隔行', () => {
    const sheet = readSheet(
      buildSalaryExportFile([row(), row({ id: 2 })], undefined, {
        pageSize: NO_PAGINATION_LIMIT,
        summaryEnabled: true,
        summaryFields: ['finalSalary'],
      }),
    );
    expect(sheet).toHaveLength(3); // 表头 + 2 行
    expect(sheet.some((cells) => String(cells[0] ?? '').includes('小计'))).toBe(false);
  });

  it('导出分页参数归一：脏值退化成不分段、不勾小计', () => {
    expect(normalizeSalaryExportPaging({})).toMatchObject({
      pageSize: NO_PAGINATION_LIMIT,
      summaryEnabled: false,
      summaryFields: [],
    });
    const parsed = normalizeSalaryExportPaging({
      pageSize: '2',
      summaryEnabled: 'true',
      summaryFields: JSON.stringify(['finalSalary', 'bogus']),
    });
    expect(parsed.pageSize).toBe(2);
    expect(parsed.summaryEnabled).toBe(true);
    expect(parsed.summaryFields).toEqual(['finalSalary']);
  });

  it('带 meta 时追加一行来源说明，追踪号可回溯到是谁导的', () => {
    const rows = readSheet(
      buildSalaryExportFile([row()], {
        operator: 'admin',
        exportedAt: '2026-12-01 17:20:00',
        traceId: 'trace-abc',
      }),
    );
    const last = rows[rows.length - 1]?.[0] as string;
    expect(last).toContain('admin');
    expect(last).toContain('trace-abc');
  });
});

describe('saveSalaryWages 的入参校验', () => {
  // 这些用例都在碰数据库之前就被拒绝，所以可以传一个空上下文。
  const context = {} as AdminContext;

  it('空列表直接拒绝：没有要改的人不该发一次写请求', async () => {
    await expect(saveSalaryWages(context, 'attendance', [])).rejects.toThrow('没有要保存的工资');
  });

  it('金额缺失不允许：批量接口只提交改过的行，漏传等于数据被清空', async () => {
    await expect(
      saveSalaryWages(context, 'attendance', [{ userId: 1 }]),
    ).rejects.toThrow('考勤工资必须是数字');
  });

  it('金额超上限在入参处就拒绝', async () => {
    await expect(
      saveSalaryWages(context, 'actual', [{ userId: 1, amount: 1e12 }]),
    ).rejects.toThrow('实际工资需在');
  });

  it('一次最多 1000 人', async () => {
    const items = Array.from({ length: 1001 }, (_, index) => ({ userId: index + 1, amount: 100 }));
    await expect(saveSalaryWages(context, 'attendance', items)).rejects.toThrow('一次最多保存');
  });

  it('工资类型只认 attendance / actual', () => {
    expect(normalizeWageField('attendance')).toBe('attendance');
    expect(normalizeWageField('actual')).toBe('actual');
    expect(normalizeWageField('deduction')).toBe('deduction');
    expect(() => normalizeWageField('other')).toThrow('工资类型不正确');
  });
});
