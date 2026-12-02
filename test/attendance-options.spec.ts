/**
 * 考勤人员下拉的可见范围单测（不连数据库）。
 *
 * 页面从「系统管理」的接口换到考勤自己的接口，唯一能保证「换接口不换数据」的
 * 就是这段条件：项目管理员看到的人必须还是本部门 + 子部门那一批。
 */
import { describe, expect, it } from 'vitest';
import { memberScopeFilter } from '../server/utils/auth/attendance-options';

describe('memberScopeFilter', () => {
  it('超管不限：不加条件、不带参数', () => {
    expect(memberScopeFilter({ departmentIds: null, selfId: 1 })).toBeNull();
  });

  it('没有部门只剩自己', () => {
    expect(memberScopeFilter({ departmentIds: [], selfId: 9 })).toEqual({
      clause: 'AND u.`id` = ?',
      params: [9],
    });
  });

  it('有部门时按映射表的归属圈人，并保留本人兜底', () => {
    const filter = memberScopeFilter({ departmentIds: [16, 17], selfId: 52 });
    expect(filter?.params).toEqual([[16, 17], 52]);
    expect(filter?.clause).toContain('`user_department`');
    expect(filter?.clause).toContain('u.`id` = ?');
    // 归属只剩映射表一处真相，不再有 user.department_id 这一支
    expect(filter?.clause).not.toContain('u.`department_id`');
  });
});
