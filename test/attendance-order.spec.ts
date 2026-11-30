import { describe, expect, it } from 'vitest';
import { monthOrderOf, orderExportPeople } from '../server/utils/auth/attendance-template';

interface Person {
  userId: number;
  name: string;
  position: string;
}

function person(userId: number, name: string, position: string): Person {
  return { userId, name, position };
}

describe('导出人员顺序', () => {
  const roster: Person[] = [
    person(3, '薄四', 'B岗'),
    person(1, '安三', 'B岗'),
    person(2, '安一', 'A岗'),
  ];

  it('没有顺序表时按岗位 + 姓名排', () => {
    expect(orderExportPeople(roster, []).map((item) => item.userId)).toEqual([2, 1, 3]);
    expect(orderExportPeople(roster, undefined).map((item) => item.userId)).toEqual([2, 1, 3]);
  });

  it('按顺序表给的先后排，与岗位无关', () => {
    // 手动把两名 B 岗排到 A 岗前面
    expect(orderExportPeople(roster, [3, 1, 2]).map((item) => item.userId)).toEqual([3, 1, 2]);
  });

  it('顺序表里多出来的 id 直接忽略', () => {
    // 999 不在名单里（可能是别的项目的人）
    expect(orderExportPeople(roster, [999, 1, 2]).map((item) => item.userId)).toEqual([1, 2, 3]);
  });

  it('顺序表没排到的人接在末尾，彼此仍按岗位 + 姓名', () => {
    // 只排了一个人，剩下两人按默认顺序补齐
    expect(orderExportPeople(roster, [3]).map((item) => item.userId)).toEqual([3, 2, 1]);
  });

  it('重复 id 只认第一次出现的位置', () => {
    expect(orderExportPeople(roster, [1, 1, 2]).map((item) => item.userId)).toEqual([1, 2, 3]);
  });

  it('不改原数组', () => {
    const source = [...roster];
    orderExportPeople(source, [3, 2, 1]);
    expect(source.map((item) => item.userId)).toEqual([3, 1, 2]);
  });
});

describe('按月取顺序表', () => {
  it('每个月用自己的那一份', () => {
    const orders = { '2026-09': [3, 2, 1], '2026-10': [1, 3, 2] };
    expect(monthOrderOf({ userOrders: orders }, '2026-09')).toEqual([3, 2, 1]);
    expect(monthOrderOf({ userOrders: orders }, '2026-10')).toEqual([1, 3, 2]);
  });

  it('该月没排过时退回全局顺序', () => {
    expect(monthOrderOf({ userOrders: { '2026-09': [2] }, userOrder: [1] }, '2026-10')).toEqual([
      1,
    ]);
  });

  it('什么都没有时返回 undefined，由调用方按默认顺序排', () => {
    expect(monthOrderOf({}, '2026-09')).toBeUndefined();
    expect(monthOrderOf({ userOrders: { '2026-09': 'oops' } }, '2026-09')).toBeUndefined();
  });

  it('非法月份 key 不会被当成顺序表', () => {
    expect(monthOrderOf({ userOrders: { '2026-13': [1] } }, '2026-09')).toBeUndefined();
  });
});
