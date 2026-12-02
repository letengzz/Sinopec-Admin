/**
 * 账号模块的入参校验单测（不连数据库）。
 *
 * 这些函数是「前端校验挂了也还有一道闸」的那道闸，所以边界必须钉死：
 * 账号字符集、密码长度、邮箱/手机格式、角色与部门的归一化、批量 id 的去重与上限。
 * 真正落库的分页、角色分配与防提权在集成验证里跑（docs/权限系统实现.md 第 11 节）。
 */
import { describe, expect, it } from 'vitest';
import {
  canOperateAccount,
  maskBankAccount,
  maskBankCode,
  maskIdCard,
  mergeAssignIds,
  normalizeUserIds,
  normalizeUserListQuery,
  normalizeUserPayload,
} from '../server/utils/auth/user-service';
import type { AdminContext } from '../server/utils/auth/rbac';

const CREATE = { requireUsername: true, requirePassword: true } as const;
const UPDATE = { requireUsername: false, requirePassword: false } as const;

describe('normalizeUserPayload', () => {
  it('新增时补齐默认值：昵称留空、状态启用、部门未分配、角色为空', () => {
    const input = normalizeUserPayload({ username: 'lin_zhi', password: '123456' }, CREATE);
    expect(input).toEqual({
      username: 'lin_zhi',
      password: '123456',
      nickname: '',
      position: '',
      // 工资同银行字段：没传 = 不修改
      attendanceSalary: undefined,
      actualSalary: undefined,
      // 没传 = 不修改（局部编辑靠这个语义保住已保存的涉密信息）
      bankName: undefined,
      bankAccount: undefined,
      bankCode: undefined,
      idCard: undefined,
      email: '',
      mobile: '',
      motto: '',
      gender: 'unknown',
      status: 'enable',
      departmentId: 0,
      departmentIds: [],
      roleIds: [],
    });
  });

  it('职位去首尾空格，超长直接拒绝', () => {
    expect(normalizeUserPayload({ position: '  项目经理  ' }, UPDATE).position).toBe('项目经理');
    expect(normalizeUserPayload({ position: 123 }, UPDATE).position).toBe('');
    expect(() => normalizeUserPayload({ position: 'x'.repeat(51) }, UPDATE)).toThrow(/职位/);
  });

  it('银行字段去首尾空格，各自按列宽拒绝超长值', () => {
    const input = normalizeUserPayload(
      { bankName: '  工商银行XX支行 ', bankAccount: ' 6222021234567890 ', bankCode: ' 102100099996 ' },
      UPDATE,
    );
    expect(input.bankName).toBe('工商银行XX支行');
    expect(input.bankAccount).toBe('6222021234567890');
    expect(input.bankCode).toBe('102100099996');
    expect(normalizeUserPayload({ bankName: 123, bankAccount: 123, bankCode: 123 }, UPDATE)).toMatchObject({
      bankName: '',
      bankAccount: '',
      bankCode: '',
    });
    expect(() => normalizeUserPayload({ bankName: 'x'.repeat(101) }, UPDATE)).toThrow(/开户行名称/);
    expect(() => normalizeUserPayload({ bankAccount: 'x'.repeat(51) }, UPDATE)).toThrow(/工资银行账号/);
    expect(() => normalizeUserPayload({ bankCode: 'x'.repeat(21) }, UPDATE)).toThrow(/银行行号/);
  });

  it('银行字段：没传表示不修改，传空串才是清空', () => {
    const untouched = normalizeUserPayload({}, UPDATE);
    expect(untouched.bankName).toBeUndefined();
    expect(untouched.bankAccount).toBeUndefined();
    expect(untouched.bankCode).toBeUndefined();
    expect(normalizeUserPayload({ bankAccount: '' }, UPDATE).bankAccount).toBe('');
  });

  it('工资金额：没传 = 不改，null / 空串 = 清空，最多两位小数', () => {
    const untouched = normalizeUserPayload({}, UPDATE);
    expect(untouched.attendanceSalary).toBeUndefined();
    expect(untouched.actualSalary).toBeUndefined();

    expect(normalizeUserPayload({ attendanceSalary: null }, UPDATE).attendanceSalary).toBeNull();
    expect(normalizeUserPayload({ attendanceSalary: '' }, UPDATE).attendanceSalary).toBeNull();
    expect(normalizeUserPayload({ actualSalary: 0 }, UPDATE).actualSalary).toBe(0);

    expect(normalizeUserPayload({ attendanceSalary: '8500.5' }, UPDATE).attendanceSalary).toBe(8500.5);
    // 多出来的小数位四舍五入到两位：库里是 decimal(12,2)，这里先收口
    expect(normalizeUserPayload({ actualSalary: 8200.567 }, UPDATE).actualSalary).toBe(8200.57);
  });

  it('工资金额越界或不是数字时拒绝，而不是静默写成 0', () => {
    expect(() => normalizeUserPayload({ attendanceSalary: -1 }, UPDATE)).toThrow(/考勤工资/);
    expect(() => normalizeUserPayload({ actualSalary: 1e10 }, UPDATE)).toThrow(/实际工资/);
    expect(() => normalizeUserPayload({ actualSalary: 'abc' }, UPDATE)).toThrow(/实际工资/);
  });

  it('脱敏值不能被当成新账号写回库里', () => {
    expect(() => normalizeUserPayload({ bankAccount: '**** **** **** 0123' }, UPDATE)).toThrow(/掩码/);
    expect(() => normalizeUserPayload({ bankCode: '********9996' }, UPDATE)).toThrow(/掩码/);
    // 列表里的身份证是掩码，原样回传会把真号覆盖成一串星号。
    expect(() => normalizeUserPayload({ idCard: '110101********1234' }, UPDATE)).toThrow(/掩码/);
  });

  it('身份证号：没传表示不修改，传空串才是清空，18 位以外拒绝', () => {
    expect(normalizeUserPayload({}, UPDATE).idCard).toBeUndefined();
    expect(normalizeUserPayload({ idCard: '' }, UPDATE).idCard).toBe('');
    expect(normalizeUserPayload({ idCard: ' 11010119900307123x ' }, UPDATE).idCard).toBe(
      '11010119900307123X',
    );
    expect(() => normalizeUserPayload({ idCard: '11010119900307123' }, UPDATE)).toThrow(/身份证/);
  });

  it('银行账号与行号脱敏只留后 4 位，长度本身也不暴露', () => {
    expect(maskBankAccount('6222021234567890123')).toBe('**** **** **** 0123');
    expect(maskBankAccount('1234')).toBe('****');
    expect(maskBankAccount('')).toBe('');
    expect(maskBankCode('102100099996')).toBe('********9996');
    expect(maskBankCode('12')).toBe('****');
    expect(maskBankCode('')).toBe('');
  });

  it('身份证号脱敏保留前 6 后 4，中间整段隐去', () => {
    expect(maskIdCard('110101199003071234')).toBe('110101********1234');
    expect(maskIdCard('')).toBe('');
    expect(maskIdCard('123')).toBe('****');
  });

  it('项目 id 只接受正整数，其它一律收敛到「未分配」', () => {
    expect(normalizeUserPayload({ departmentId: 5 }, UPDATE).departmentId).toBe(5);
    expect(normalizeUserPayload({ departmentId: '7' }, UPDATE).departmentId).toBe(7);
    expect(normalizeUserPayload({ departmentId: -3 }, UPDATE).departmentId).toBe(0);
    expect(normalizeUserPayload({ departmentId: 'x' }, UPDATE).departmentId).toBe(0);
    expect(normalizeUserPayload({}, UPDATE).departmentId).toBe(0);
  });

  it('多选项目：去重、去非法值，主项目取第一项', () => {
    const input = normalizeUserPayload(
      { departmentIds: [3, '5', 3, 0, -1, 'x'] },
      UPDATE,
    );
    expect(input.departmentIds).toEqual([3, 5]);
    expect(input.departmentId).toBe(3);
  });

  it('多选项目优先于单值 departmentId，空数组表示未分配', () => {
    expect(normalizeUserPayload({ departmentIds: [], departmentId: 8 }, UPDATE)).toMatchObject({
      departmentId: 0,
      departmentIds: [],
    });
    expect(normalizeUserPayload({ departmentIds: [2, 4], departmentId: 8 }, UPDATE)).toMatchObject({
      departmentId: 2,
      departmentIds: [2, 4],
    });
  });

  it('性别只认 unknown / male / female，其它值落到保密', () => {
    expect(normalizeUserPayload({ gender: 'female' }, UPDATE).gender).toBe('female');
    expect(normalizeUserPayload({ gender: 'male' }, UPDATE).gender).toBe('male');
    expect(normalizeUserPayload({ gender: '女' }, UPDATE).gender).toBe('unknown');
    expect(normalizeUserPayload({}, UPDATE).gender).toBe('unknown');
  });

  it('角色 id 去重并丢掉非法值', () => {
    const input = normalizeUserPayload({ roles: [1, '2', 2, 0, -1, 'x'] }, UPDATE);
    expect(input.roleIds).toEqual([1, 2]);
  });

  it('账号太短、含中文、密码过短都会被拒绝', () => {
    expect(() => normalizeUserPayload({ username: 'ab', password: '123456' }, CREATE)).toThrow();
    expect(() => normalizeUserPayload({ username: '张三', password: '123456' }, CREATE)).toThrow();
    expect(() => normalizeUserPayload({ username: 'zhangsan', password: '123' }, CREATE)).toThrow();
  });

  it('邮箱与手机号只做格式校验，允许留空', () => {
    expect(() => normalizeUserPayload({ username: 'zhangsan', password: '123456', email: 'a@b' }, CREATE)).toThrow();
    expect(() =>
      normalizeUserPayload({ username: 'zhangsan', password: '123456', mobile: 'abc' }, CREATE),
    ).toThrow();
    const input = normalizeUserPayload(
      { username: 'zhangsan', password: '123456', email: 'a@b.co', mobile: '+86 138-0000-0000' },
      CREATE,
    );
    expect(input.email).toBe('a@b.co');
    expect(input.mobile).toBe('+86 138-0000-0000');
  });

  it('编辑时不校验账号，空密码视为不修改', () => {
    const input = normalizeUserPayload({ id: 7, nickname: '新昵称', status: 'disable' }, UPDATE);
    expect(input.password).toBe('');
    expect(input.status).toBe('disable');
    expect(input.nickname).toBe('新昵称');
  });

  it('编辑时填了短密码仍然报错，避免「以为改了其实没改」', () => {
    expect(() => normalizeUserPayload({ password: '123' }, UPDATE)).toThrow();
  });
});

describe('normalizeUserListQuery', () => {
  it('页码与条数被夹在合理区间', () => {
    expect(normalizeUserListQuery({ page: '0', limit: '999' })).toMatchObject({ page: 1, limit: 100 });
    expect(normalizeUserListQuery({ page: '-3', limit: '0' })).toMatchObject({ page: 1, limit: 10 });
  });

  it('关键词去空格，状态只认白名单，部门/角色 id 收敛为非负整数', () => {
    expect(normalizeUserListQuery({ keyword: '  lin  ', status: 'enable' })).toMatchObject({
      keyword: 'lin',
      status: 'enable',
    });
    expect(normalizeUserListQuery({ status: 'delete' }).status).toBe('');
    expect(normalizeUserListQuery({ departmentId: '5' }).departmentId).toBe(5);
    expect(normalizeUserListQuery({ departmentId: -2 }).departmentId).toBe(0);
    expect(normalizeUserListQuery({ departmentId: 'x' }).departmentId).toBe(0);
    expect(normalizeUserListQuery({ roleId: '3' }).roleId).toBe(3);
    expect(normalizeUserListQuery({ roleId: -1 }).roleId).toBe(0);
    expect(normalizeUserListQuery({ roleId: 'x' }).roleId).toBe(0);
    expect(normalizeUserListQuery({}).roleId).toBe(0);
  });

  it('性别只认 unknown / male / female，其它值一律「不限」', () => {
    expect(normalizeUserListQuery({ gender: 'male' }).gender).toBe('male');
    expect(normalizeUserListQuery({ gender: 'female' }).gender).toBe('female');
    expect(normalizeUserListQuery({ gender: 'unknown' }).gender).toBe('unknown');
    for (const bad of ['MALE', 'other', '', 1, null, {}, undefined]) {
      expect(normalizeUserListQuery({ gender: bad }).gender).toBe('');
    }
  });

  it('排除角色 id 也收敛为非负整数（分配用户弹窗用）', () => {
    expect(normalizeUserListQuery({ excludeRoleId: '4' }).excludeRoleId).toBe(4);
    expect(normalizeUserListQuery({ excludeRoleId: -8 }).excludeRoleId).toBe(0);
    expect(normalizeUserListQuery({ excludeRoleId: 'x' }).excludeRoleId).toBe(0);
    expect(normalizeUserListQuery({}).excludeRoleId).toBe(0);
  });

  it('excludeSelf 只认 true / "true" / 1', () => {
    expect(normalizeUserListQuery({ excludeSelf: true }).excludeSelf).toBe(true);
    expect(normalizeUserListQuery({ excludeSelf: 'true' }).excludeSelf).toBe(true);
    expect(normalizeUserListQuery({ excludeSelf: 1 }).excludeSelf).toBe(true);
    expect(normalizeUserListQuery({ excludeSelf: 'yes' }).excludeSelf).toBe(false);
    expect(normalizeUserListQuery({}).excludeSelf).toBe(false);
  });
});

describe('normalizeUserIds', () => {
  it('去重、丢掉非法值', () => {
    expect(normalizeUserIds([1, '2', 2, 0, -1, 'x', null])).toEqual([1, 2]);
  });

  it('空列表与超量都会报错', () => {
    expect(() => normalizeUserIds([])).toThrow();
    expect(() => normalizeUserIds(Array.from({ length: 101 }, (_, index) => index + 1))).toThrow();
  });
});

describe('mergeAssignIds', () => {
  it('替换：只留新选的，老值全部丢掉', () => {
    expect(mergeAssignIds([1, 2, 3], [3, 4], 'replace')).toEqual([3, 4]);
  });

  it('追加：老值在前、新值补在后面，重复的不新增', () => {
    // 顺序有意义：项目列表第一个就是主项目，追加不能把它顶掉。
    expect(mergeAssignIds([1, 2], [2, 3], 'append')).toEqual([1, 2, 3]);
  });

  it('两边都空 / 只有老值：追加和替换结果一致', () => {
    expect(mergeAssignIds([], [], 'append')).toEqual([]);
    expect(mergeAssignIds([5], [], 'append')).toEqual([5]);
    expect(mergeAssignIds([5], [], 'replace')).toEqual([]);
  });

  it('非法值与 0 一律丢掉（0 不是项目，也不是角色）', () => {
    expect(mergeAssignIds([0, -1, 1.5, 2], [0, 3], 'append')).toEqual([2, 3]);
  });
});

describe('canOperateAccount', () => {
  /** 只用到 `isSuper` 与 `ruleIds`。 */
  const context = (ruleIds: string[], isSuper = false): AdminContext =>
    ({ isSuper, ruleIds }) as unknown as AdminContext;

  /** 技术中心管理员：用户管理（4-8）、系统（15）、个人中心（37-39），没有仪表盘（1）。 */
  const departmentAdmin = context(['4', '5', '6', '7', '8', '15', '37', '38', '39']);
  const member = { code: 'member', name: '普通用户', rules: '1,37,38,39', status: 1 };

  it('管得了部门里的普通用户：最小角色里的仪表盘不算越权', () => {
    // 严格子集校验会在这里判 false —— 管理员没有节点 1，界面上编辑/删除会整片消失。
    expect(canOperateAccount(departmentAdmin, [member])).toBe(true);
  });

  it('老库没有 code 时按名字认最小角色', () => {
    expect(canOperateAccount(departmentAdmin, [{ name: '普通用户', rules: '1,37,38,39', status: 1 }])).toBe(
      true,
    );
  });

  it('多角色：最小角色被忽略，其余角色仍要落在我的范围内', () => {
    const ownRole = { code: 'admin', name: '管理员', rules: '4,5,6,7,8,15,37,38,39', status: 1 };
    const higher = { code: 'ops', name: '运营管理员', rules: '5,6,7,46', status: 1 };
    expect(canOperateAccount(departmentAdmin, [member, ownRole])).toBe(true);
    // 46（公告管理）不在我的规则里 —— 目标权限更高，仍然拒绝。
    expect(canOperateAccount(departmentAdmin, [member, higher])).toBe(false);
  });

  it('超管账号谁都动不了，超管自己不受限', () => {
    const superRole = { code: 'super', name: '超级管理员', rules: '*', status: 1 };
    expect(canOperateAccount(departmentAdmin, [member, superRole])).toBe(false);
    expect(canOperateAccount(context([], true), [superRole])).toBe(true);
  });

  it('没有任何角色的人按「无可比规则」放行', () => {
    expect(canOperateAccount(departmentAdmin, [])).toBe(true);
  });
});
