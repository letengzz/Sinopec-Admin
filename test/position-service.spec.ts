/**
 * 职位字典的纯函数单测（不连数据库）。
 *
 * 两条规则最值得钉死：
 *   ① 祖先项目只能「显示」，不能变成可维护节点 —— 否则项目管理员顺着左侧树
 *      点上去，就以为自己能改上级项目的职位；
 *   ② 同一项目内名称唯一（忽略大小写与首尾空格），但跨项目可以重名。
 * 真正落库的唯一键、范围校验在集成验证里跑（接口层）。
 */
import { describe, expect, it } from 'vitest';
import {
  collectVisibleDepartmentRows,
  hasDuplicatePositionName,
  normalizePositionInput,
  parseDepartmentIds,
} from '../server/utils/auth/position-service';

const rows = [
  { id: 1, pid: 0, name: '石家庄炼化', weigh: 100, status: 1 },
  { id: 2, pid: 1, name: '石家庄炼化-架设队', weigh: 90, status: 1 },
  { id: 3, pid: 2, name: '石家庄炼化-架设队-一班', weigh: 80, status: 1 },
  { id: 4, pid: 1, name: '石家庄炼化-土建队', weigh: 70, status: 1 },
];

describe('collectVisibleDepartmentRows', () => {
  it('超管（null）拿到全部项目，且都可维护', () => {
    const list = collectVisibleDepartmentRows(rows, null);
    expect(list.map((row) => row.id)).toEqual([1, 2, 3, 4]);
    expect(list.every((row) => row.inScope)).toBe(true);
  });

  it('项目管理员：自己的项目可维护，祖先只用于显示层级', () => {
    const list = collectVisibleDepartmentRows(rows, [2]);
    expect(list.map((row) => row.id)).toEqual([1, 2]);
    expect(list.find((row) => row.id === 2)?.inScope).toBe(true);
    expect(list.find((row) => row.id === 1)?.inScope).toBe(false);
  });

  it('孙子项目往回补齐整条祖先链，兄弟项目不出现', () => {
    const list = collectVisibleDepartmentRows(rows, [3]);
    expect(list.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(list.filter((row) => row.inScope).map((row) => row.id)).toEqual([3]);
    expect(list.some((row) => row.id === 4)).toBe(false);
  });

  it('没有分配项目时什么也看不到（不会退化成全量）', () => {
    expect(collectVisibleDepartmentRows(rows, [])).toEqual([]);
  });

  it('范围里混进不存在的 id 时忽略它，其余照常', () => {
    const list = collectVisibleDepartmentRows(rows, [999, 2]);
    expect(list.map((row) => row.id)).toEqual([1, 2]);
  });

  it('父级缺失的脏数据当成顶级，不会把整行丢掉', () => {
    const orphan = [{ id: 8, pid: 99, name: '孤儿项目', weigh: 0, status: 1 }];
    const list = collectVisibleDepartmentRows(orphan, [8]);
    expect(list).toHaveLength(1);
    expect(list[0]?.inScope).toBe(true);
  });

  it('pid 成环时只停下，不会把请求打挂', () => {
    const cycle = [
      { id: 1, pid: 2, name: 'A', weigh: 0, status: 1 },
      { id: 2, pid: 1, name: 'B', weigh: 0, status: 1 },
    ];
    const list = collectVisibleDepartmentRows(cycle, [1]);
    expect(list.map((row) => row.id).sort()).toEqual([1, 2]);
  });
});

describe('normalizePositionInput', () => {
  it('补齐默认值：排序 0、状态启用、名称去首尾空格', () => {
    expect(normalizePositionInput({ name: '  架子工 ', departmentId: 3 })).toEqual({
      name: '架子工',
      departmentId: 3,
      weigh: 0,
      status: 1,
    });
  });

  it('权重取整，状态 0/false 都归成停用', () => {
    expect(normalizePositionInput({ name: '安全员', departmentId: 2, weigh: 9.8 })).toMatchObject({
      weigh: 9,
    });
    expect(normalizePositionInput({ name: '安全员', departmentId: 2, status: 0 }).status).toBe(0);
    expect(normalizePositionInput({ name: '安全员', departmentId: 2, status: false }).status).toBe(0);
    expect(normalizePositionInput({ name: '安全员', departmentId: 2, status: 7 }).status).toBe(1);
  });

  it('名称为空或过长直接拒绝', () => {
    expect(() => normalizePositionInput({ name: '   ', departmentId: 2 })).toThrow(/不能为空/);
    expect(() => normalizePositionInput({ name: 'x'.repeat(51), departmentId: 2 })).toThrow(/50/);
  });

  it('必须落在某个项目下', () => {
    expect(() => normalizePositionInput({ name: '架子工' })).toThrow(/所属项目/);
    expect(() => normalizePositionInput({ name: '架子工', departmentId: 0 })).toThrow(/所属项目/);
    expect(() => normalizePositionInput({ name: '架子工', departmentId: 2.5 })).toThrow(/所属项目/);
  });
});

describe('hasDuplicatePositionName', () => {
  const existing = [
    { id: 1, name: '架子工' },
    { id: 2, name: 'Tech Lead' },
  ];

  it('同名（忽略大小写与空格）判重', () => {
    expect(hasDuplicatePositionName(existing, ' 架子工 ')).toBe(true);
    expect(hasDuplicatePositionName(existing, 'tech lead')).toBe(true);
  });

  it('编辑时排除自己', () => {
    expect(hasDuplicatePositionName(existing, '架子工', 1)).toBe(false);
    expect(hasDuplicatePositionName(existing, 'tech lead', 1)).toBe(true);
  });

  it('不同名字不判重，空名字也不判重（由必填校验先拦）', () => {
    expect(hasDuplicatePositionName(existing, '安全员')).toBe(false);
    expect(hasDuplicatePositionName(existing, '  ')).toBe(false);
  });
});

describe('parseDepartmentIds', () => {
  it('逗号串解析成去重后的正整数数组', () => {
    expect(parseDepartmentIds('17,2')).toEqual([17, 2]);
    expect(parseDepartmentIds('17, 2 ,17')).toEqual([17, 2]);
    expect(parseDepartmentIds(' 17,,2,')).toEqual([17, 2]);
  });

  it('也接受数组（query 参数重复出现时 h3 给的是数组）', () => {
    expect(parseDepartmentIds(['17', '2'])).toEqual([17, 2]);
  });

  it('非法值直接丢，不抛错 —— 下拉拿不到最多是选不了，不该让人看见红字', () => {
    expect(parseDepartmentIds('abc,0,-3,1.5,8')).toEqual([8]);
    expect(parseDepartmentIds('')).toEqual([]);
    expect(parseDepartmentIds(undefined)).toEqual([]);
    expect(parseDepartmentIds(null)).toEqual([]);
    expect(parseDepartmentIds({})).toEqual([]);
  });

  it('超过 50 个只取前 50，防滥用', () => {
    const text = Array.from({ length: 80 }, (_, index) => index + 1).join(',');
    expect(parseDepartmentIds(text)).toHaveLength(50);
  });
});
