/**
 * 角色编码的入参校验单测（不连数据库）。
 *
 * 编码是代码与配置里引用的稳定标识，所以格式、大小写归一、空值语义必须钉死；
 * 唯一性要查库，放在接口层验证（assertRoleCodeAvailable）。
 */
import { describe, expect, it } from 'vitest';
import {
  canAssignRole,
  canOperateRole,
  isFloorRole,
  normalizeRoleCode,
} from '../server/utils/auth/role-service';
import type { AdminContext } from '../server/utils/auth/rbac';

/** 只用到 `isSuper` 与 `ruleIds`，其余字段与本组断言无关。 */
function context(ruleIds: string[], isSuper = false): AdminContext {
  return { isSuper, ruleIds } as unknown as AdminContext;
}

/** 部门管理员：有用户管理（4-7）、系统（15）和个人中心（37-39），但没有仪表盘（1）。 */
const departmentAdmin = context(['5', '6', '7', '37', '38', '39', '15', '4']);
const memberRole = { code: 'member', name: '普通用户', rules: '1,37,38,39' };

describe('normalizeRoleCode', () => {
  it('去空格并统一小写', () => {
    expect(normalizeRoleCode('  FINANCE_Manager ')).toBe('finance_manager');
  });

  it('接受字母、数字、下划线与中划线', () => {
    expect(normalizeRoleCode('ops-2')).toBe('ops-2');
    expect(normalizeRoleCode('super_admin')).toBe('super_admin');
  });

  it('空值收敛成空串：允许多个角色先不填编码', () => {
    expect(normalizeRoleCode(undefined)).toBe('');
    expect(normalizeRoleCode(null)).toBe('');
    expect(normalizeRoleCode(123)).toBe('');
    expect(normalizeRoleCode('   ')).toBe('');
  });

  it('中文、空格、斜杠、单字符和超长都拒绝', () => {
    for (const bad of ['管理员', '角色 编码', 'system/role', 'a', 'x'.repeat(51), 'role@name']) {
      expect(() => normalizeRoleCode(bad)).toThrow(/角色编码/);
    }
  });
});

describe('isFloorRole', () => {
  it('认编码 member / guest', () => {
    expect(isFloorRole({ code: 'member', name: '随便叫什么' })).toBe(true);
    expect(isFloorRole({ code: ' Guest ', name: '' })).toBe(true);
  });

  it('老库没有 code 时按名字认（含改名前后的两种叫法）', () => {
    expect(isFloorRole({ code: '', name: '普通用户' })).toBe(true);
    expect(isFloorRole({ code: null, name: '只读访客' })).toBe(true);
  });

  it('其它角色不算下界', () => {
    expect(isFloorRole({ code: 'admin', name: '管理员' })).toBe(false);
    expect(isFloorRole({ code: '', name: '' })).toBe(false);
  });
});

describe('canAssignRole', () => {
  it('部门管理员缺仪表盘节点，管不了「普通用户」，但能分配它', () => {
    const role = { ...memberRole };
    // 严格子集校验会挡住导入：「普通用户」有仪表盘（1），部门管理员没有。
    expect(canOperateRole(departmentAdmin, role)).toBe(false);
    // 分配只看「不高于自己」，最小角色在权限格下界，必须放行。
    expect(canAssignRole(departmentAdmin, role)).toBe(true);
  });

  it('老库按名字找到的最小角色同样可分配', () => {
    expect(canAssignRole(departmentAdmin, { code: '', name: '普通用户', rules: '1,37,38,39' })).toBe(
      true,
    );
  });

  it('超管角色（*）谁都不能分配，超管自己除外', () => {
    const superRole = { code: 'super', name: '超级管理员', rules: '*' };
    expect(canAssignRole(departmentAdmin, superRole)).toBe(false);
    expect(canAssignRole(context([], true), superRole)).toBe(true);
  });

  it('比自己权限高的普通角色仍然拒绝', () => {
    expect(canAssignRole(departmentAdmin, { code: 'ops', name: '运营管理员', rules: '5,6,7,46' })).toBe(
      false,
    );
  });

  it('自己权限范围内的角色可以分配（本部门管理员角色）', () => {
    expect(
      canAssignRole(departmentAdmin, { code: 'admin', name: '管理员', rules: '5,6,7,37,38,39,15,4' }),
    ).toBe(true);
  });
});
