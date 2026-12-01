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
  normalizeSalaryQuery,
  type SalaryRow,
} from '../server/utils/auth/salary-service';

function row(overrides: Partial<SalaryRow> = {}): SalaryRow {
  return {
    id: 1,
    username: 'zhangsan',
    nickname: '张三',
    departmentName: '技术中心',
    position: '工程师',
    attendanceSalary: 12000,
    actualSalary: 11800,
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
  it('什么都没传时给一套可直接执行的默认值', () => {
    expect(normalizeSalaryQuery(undefined)).toEqual({
      page: 1,
      limit: 10,
      keyword: '',
      departmentId: 0,
      state: '',
    });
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
});

describe('buildSalaryExportFile', () => {
  it('表头齐全，且不含银行卡、身份证这类涉密列', () => {
    const rows = readSheet(buildSalaryExportFile([row()]));
    expect(rows[0]).toEqual([
      '姓名',
      '账号',
      '项目',
      '职位',
      '考勤工资',
      '实际工资',
      '定薪状态',
      '账号状态',
    ]);
    const header = (rows[0] as string[]).join('、');
    for (const forbidden of ['银行', '身份证', '卡号']) {
      expect(header).not.toContain(forbidden);
    }
  });

  it('金额写成数字：导出的人直接求和，不用先「转为数值」', () => {
    const rows = readSheet(buildSalaryExportFile([row()]));
    expect(rows[1]).toEqual([
      '张三',
      'zhangsan',
      '技术中心',
      '工程师',
      12000,
      11800,
      '已定薪',
      '启用',
    ]);
  });

  it('未定薪留空而不是 0：0 元和「还没谈」是两件事', () => {
    const rows = readSheet(
      buildSalaryExportFile([row({ attendanceSalary: null, actualSalary: null })]),
    );
    expect(rows[1]?.[4]).toBe('');
    expect(rows[1]?.[5]).toBe('');
    expect(rows[1]?.[6]).toBe('未定薪');
  });

  it('只填了其中一个也算已定薪', () => {
    const rows = readSheet(buildSalaryExportFile([row({ actualSalary: null })]));
    expect(rows[1]?.[6]).toBe('已定薪');
  });

  it('停用账号在表里写明「停用」，不要只剩一个 status 码', () => {
    const rows = readSheet(buildSalaryExportFile([row({ status: 'disable' })]));
    expect(rows[1]?.[7]).toBe('停用');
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
