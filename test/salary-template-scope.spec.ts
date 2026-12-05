/**
 * 工资导出模板按项目区分：
 *
 *   · 传了项目 → 只回「这个项目 + 通用（0）」，SQL 必须带 `IN (0, ?)`；
 *   · 不传项目 → 回全部（设置里「全部项目」视图，按项目名区分）；
 *   · 上传时把项目写进 `department_id`，返回里带上项目名，列表直接能显示。
 *
 * 不连真库：假连接只按 SQL 形态回数据，钉死的是参数与落库字段，不是 MySQL 行为。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listSalaryTemplates, saveSalaryTemplate } from '../server/utils/auth/salary-template';

interface QueryCall {
  sql: string;
  params: unknown[];
}

interface TemplateRow {
  id: number;
  name: string;
  file_name: string;
  size: number;
  create_time: number;
  creator_name: string;
  mapped: number;
  department_id: number;
  department_name: string;
}

const mockState = vi.hoisted(() => ({
  calls: [] as QueryCall[],
  rows: [] as TemplateRow[],
}));

vi.mock('../server/database/pool', () => ({
  getPool: () => ({
    query: async (sql: string, params: unknown[] = []) => {
      mockState.calls.push({ sql, params });
      if (sql.includes('FROM `department`')) {
        const id = Number(params[0] ?? 0);
        return id === 99 ? [[], []] : [[{ name: '甲项目' }], []];
      }
      if (sql.includes('COUNT(*)')) return [[{ total: 0 }], []];
      if (sql.startsWith('INSERT INTO `salary_export_template`')) return [{ insertId: 7 }, []];
      return [mockState.rows, []];
    },
  }),
}));

const row = (overrides: Partial<TemplateRow> = {}): TemplateRow => ({
  id: 1,
  name: '工资表',
  file_name: '工资表.xlsx',
  size: 1024,
  create_time: 1_760_000_000,
  creator_name: '管理员',
  mapped: 1,
  department_id: 3,
  department_name: '甲项目',
  ...overrides,
});

describe('工资导出模板按项目区分', () => {
  beforeEach(() => {
    mockState.calls = [];
    mockState.rows = [];
  });

  it('带项目时只查「本项目 + 通用」，返回里带项目名', async () => {
    mockState.rows = [row(), row({ id: 2, department_id: 0, department_name: '' })];

    const list = await listSalaryTemplates(3);

    const call = mockState.calls[0]!;
    expect(call.sql).toContain('t.`department_id` IN (0, ?)');
    expect(call.params).toEqual([3]);
    expect(list.map((item) => ({ id: item.id, departmentId: item.departmentId, departmentName: item.departmentName }))).toEqual([
      { id: 1, departmentId: 3, departmentName: '甲项目' },
      { id: 2, departmentId: 0, departmentName: '' },
    ]);
  });

  it('不带项目时回全部，不拼 WHERE', async () => {
    mockState.rows = [row(), row({ id: 2, department_id: 4, department_name: '乙项目' })];

    const list = await listSalaryTemplates();

    const call = mockState.calls[0]!;
    expect(call.sql).not.toContain('IN (0, ?)');
    expect(call.params).toEqual([]);
    expect(list.map((item) => item.departmentId)).toEqual([3, 4]);
  });

  it('上传模板时把项目写进 department_id，返回项目名', async () => {
    const file = Buffer.concat([Buffer.from('PK'), Buffer.alloc(16)]);

    const created = await saveSalaryTemplate(
      file,
      '甲项目工资表.xlsx',
      { id: 1, username: 'admin', nickname: '管理员' },
      3,
    );

    const insert = mockState.calls.find((call) =>
      call.sql.startsWith('INSERT INTO `salary_export_template`'),
    );
    expect(insert).toBeTruthy();
    expect(insert!.params[4]).toBe(3);
    expect(created.departmentId).toBe(3);
    expect(created.departmentName).toBe('甲项目');
  });

  it('上传时项目不存在直接拒绝，不落一条谁都看不到的模板', async () => {
    const file = Buffer.concat([Buffer.from('PK'), Buffer.alloc(16)]);

    await expect(
      saveSalaryTemplate(file, '工资表.xlsx', { id: 1, username: 'admin' }, 99),
    ).rejects.toThrow('模板所属项目不存在');
  });
});
