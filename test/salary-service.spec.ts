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
  normalizeSalaryQuery,
  normalizeWageField,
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
    actualSalary: 290,
    monthHours: 176,
    finalSalary: 6600,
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
    expect(normalizeSalaryQuery({ limit: 9999 }).limit).toBe(100);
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

describe('computeFinalSalary', () => {
  it('工时按标准日工时折成工日再乘日工资：176h / 8h × 300 = 6600', () => {
    expect(computeFinalSalary(176, 300, 8)).toBe(6600);
  });

  it('半天就是半天：4h / 8h × 300 = 150', () => {
    expect(computeFinalSalary(4, 300, 8)).toBe(150);
  });

  it('没定薪返回 null（不是 0）：0 元和「还没谈」是两件事', () => {
    expect(computeFinalSalary(176, null, 8)).toBeNull();
  });

  it('没有工时就是 0 元，小数保留两位', () => {
    expect(computeFinalSalary(0, 300, 8)).toBe(0);
    expect(computeFinalSalary(7, 300, 8)).toBe(262.5);
  });
});

describe('buildSalaryExportFile', () => {
  it('表头齐全，且不含账号、实际工资、银行卡、身份证这类字段', () => {
    const rows = readSheet(buildSalaryExportFile([row()], { operator: 'a', exportedAt: 'now', traceId: 't', month: '2026-11' }));
    expect(rows[0]).toEqual([
      '月份',
      '姓名',
      '项目',
      '职位',
      '考勤工资',
      '考勤工时',
      '最终工资',
      '是否发薪',
      '定薪状态',
      '账号状态',
    ]);
    const columns = rows[0] as string[];
    for (const forbidden of ['账号', '实际工资', '银行', '身份证', '卡号']) {
      expect(columns).not.toContain(forbidden);
    }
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
      176,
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
    const rows = readSheet(buildSalaryExportFile([row({ actualSalary: null })]));
    expect(rows[1]?.[8]).toBe('已定薪');
  });

  it('停用账号在表里写明「停用」，不要只剩一个 status 码', () => {
    const rows = readSheet(buildSalaryExportFile([row({ status: 'disable' })]));
    expect(rows[1]?.[9]).toBe('停用');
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
    expect(() => normalizeWageField('other')).toThrow('工资类型不正确');
  });
});
