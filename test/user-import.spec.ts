/**
 * 账号导入/导出的纯函数单测。
 *
 * 只测「不碰库」的那一层：Excel 解析、表头识别、模板与导出文件的表结构、
 * 策略归一化。校验与冲突判定需要数据库（`prepareUserImport`），
 * 那部分由接口层和手工验收覆盖 —— 在这里造假库只会测出「我的 mock 长什么样」。
 */
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import {
  buildUserExportFile,
  buildUserImportTemplate,
  MAX_IMPORT_ROWS,
  normalizeImportStrategies,
  parseImportSalary,
  parseUserImportFile,
  resolveImportUsername,
  suggestImportUsername,
  type ImportField,
} from '../server/utils/auth/user-import';

function sheetBuffer(rows: unknown[][]): Buffer {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), '用户数据');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

/** 从导出/模板的字节里读回二维数组，用来断言表头与内容。 */
function readBack(buffer: Buffer, sheetName?: string): unknown[][] {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[sheetName ?? workbook.SheetNames[0]!];
  return XLSX.utils.sheet_to_json<unknown[]>(sheet!, { header: 1, raw: false, defval: '' });
}

const HEADER = [
  '账号（可留空）',
  '姓名',
  '身份证号',
  '职位',
  '考勤工资',
  '实际工资',
  '开户行名称',
  '工资银行账号',
  '银行行号',
  '邮箱',
  '手机号',
  '性别',
  '项目',
];

describe('parseUserImportFile', () => {
  it('按表头取列，行号与表格一致（空白行跳过但不占错位）', () => {
    const { rows } = parseUserImportFile(
      sheetBuffer([
        HEADER,
        [
          'zhangsan',
          '张三',
          '110101199003071234',
          '工程师',
          '8500',
          '8,500.50',
          '工商银行XX支行',
          '6222021234567890',
          '102100099996',
          'z@a.com',
          '13800138000',
          '男',
          '技术部',
        ],
        [],
        ['lisi', '李四', '', '', '', '', '', '', '', '', '', '', ''],
      ]),
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]!.line).toBe(2);
    expect(rows[0]!.cells.username).toBe('zhangsan');
    expect(rows[0]!.cells.idCard).toBe('110101199003071234');
    expect(rows[0]!.cells.position).toBe('工程师');
    // 金额先按原文保留，格式化与校验留给 prepareUserImport（见 parseImportSalary 用例）。
    expect(rows[0]!.cells.attendanceSalary).toBe('8500');
    expect(rows[0]!.cells.actualSalary).toBe('8,500.50');
    expect(rows[0]!.cells.bankName).toBe('工商银行XX支行');
    expect(rows[0]!.cells.bankAccount).toBe('6222021234567890');
    expect(rows[0]!.cells.bankCode).toBe('102100099996');
    expect(rows[0]!.cells.department).toBe('技术部');
    // 空白行之后的那一行，行号仍然是 4
    expect(rows[1]!.line).toBe(4);
    expect(rows[1]!.cells.email).toBe('');
  });

  it('认常见表头别名，多余的列不影响解析', () => {
    const { rows } = parseUserImportFile(
      sheetBuffer([
        ['用户名', '姓名', '备注', '岗位', '考勤工资', '实发工资', '开户行', '银行账号', '联行号', '手机', '项目'],
        [
          'wangwu',
          '王五',
          '这一列不会被读取',
          '技术主管',
          '8200',
          '8000',
          '建设银行XX支行',
          '6217001234567890',
          '105100000000',
          '13900139000',
          '技术部',
        ],
      ]),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.cells.username).toBe('wangwu');
    expect(rows[0]!.cells.nickname).toBe('王五');
    expect(rows[0]!.cells.position).toBe('技术主管');
    expect(rows[0]!.cells.attendanceSalary).toBe('8200');
    expect(rows[0]!.cells.actualSalary).toBe('8000');
    expect(rows[0]!.cells.bankName).toBe('建设银行XX支行');
    expect(rows[0]!.cells.bankAccount).toBe('6217001234567890');
    expect(rows[0]!.cells.bankCode).toBe('105100000000');
    expect(rows[0]!.cells.mobile).toBe('13900139000');
    expect(rows[0]!.cells.department).toBe('技术部');
  });

  it('老模板里的密码 / 角色 / 状态列不报错，但要报告「这几列不会生效」', () => {
    const { rows, ignoredColumns } = parseUserImportFile(
      sheetBuffer([
        ['账号', '密码', '姓名', '角色', '状态'],
        ['wangwu', '123456', '王五', '运营,客服', '停用'],
      ]),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.cells.username).toBe('wangwu');
    expect(ignoredColumns.sort()).toEqual(['密码', '角色', '状态'].sort());
  });

  it('手机号存成数字时不会变成科学计数法', () => {
    const { rows } = parseUserImportFile(
      sheetBuffer([
        ['账号', '手机号'],
        ['zhaoliu', 13800138000],
      ]),
    );
    expect(rows[0]!.cells.mobile).toBe('13800138000');
  });

  it('表头不在第一行也能找到（上方有标题行）', () => {
    const { rows } = parseUserImportFile(
      sheetBuffer([
        ['用户导入表'],
        HEADER,
        ['sunqi', '孙琦', '', '', '', '', '', '', '', '', '', '', ''],
      ]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.line).toBe(3);
  });

  it('账号列整列删掉也能解析（账号留空，由姓名 + 手机号生成）', () => {
    const { rows } = parseUserImportFile(
      sheetBuffer([
        ['姓名', '手机号', '项目'],
        ['侯佳成', '13800001234', '技术部'],
      ]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cells.username).toBe('');
    expect(rows[0]!.cells.nickname).toBe('侯佳成');
    expect(rows[0]!.cells.mobile).toBe('13800001234');
    expect(rows[0]!.cells.department).toBe('技术部');
  });

  it('认不出表头时给出可执行的提示', () => {
    // 只有「姓名」一列，没有别的已知列 —— 宁可报错，也不要把说明行当表头读进来。
    expect(() => parseUserImportFile(sheetBuffer([['姓名'], ['张三']]))).toThrow(/表头/);
    // 连姓名 / 账号都没有的表，无法定位人员。
    expect(() => parseUserImportFile(sheetBuffer([['邮箱', '手机号'], ['a@b.com', '138']]))).toThrow(
      /表头/,
    );
  });

  it('超过行数上限直接拒绝，不让人等一个注定失败的请求', () => {
    const body = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, index) => [
      `user${index}`,
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
    ]);
    expect(() => parseUserImportFile(sheetBuffer([HEADER, ...body]))).toThrow(/最多导入/);
  });
});

describe('buildUserImportTemplate', () => {
  it('数据表的表头就是解析器认的那一套，且不含密码 / 角色 / 状态', () => {
    const data = readBack(buildUserImportTemplate(), '用户数据');
    expect(data[0]).toEqual(HEADER);
    expect(data[0]).not.toContain('密码');
    expect(data[0]).not.toContain('角色');
    expect(data[0]).not.toContain('状态');
    expect(String(data[1]![0])).toBe('zhangsan');
  });

  it('模板能被自己的解析器读回来（示例行可直接导入）', () => {
    const { rows, ignoredColumns } = parseUserImportFile(buildUserImportTemplate());
    expect(rows).toHaveLength(1);
    expect(ignoredColumns).toEqual([]);
    expect(rows[0]!.cells).toMatchObject({
      username: 'zhangsan',
      nickname: '张三',
      idCard: '110101199003071234',
      position: '工程师',
      attendanceSalary: '8500',
      actualSalary: '8200',
      bankName: '中国工商银行XX支行',
      bankAccount: '6222021234567890123',
      bankCode: '102100099996',
      department: '技术部',
    });
  });

  it('附带的填写说明不影响解析（只读第一张表）', () => {
    const { rows } = parseUserImportFile(buildUserImportTemplate());
    expect(rows.every((row) => row.cells.username !== '字段')).toBe(true);
  });
});

describe('buildUserExportFile', () => {
  it('导出列与模板对齐（多出角色/状态/时间等只读列），且不含密码', () => {
    const data = readBack(
      buildUserExportFile([
        {
          username: 'zhangsan',
          nickname: '张三',
          position: '工程师',
          attendanceSalary: 8500,
          actualSalary: 8200.5,
          bankName: '工商银行XX支行',
          bankAccount: '6222021234567890',
          bankCode: '102100099996',
          email: 'z@a.com',
          mobile: '13800138000',
          gender: 'male',
          departmentName: '技术部',
          roleNames: '普通用户、运营',
          status: 'disable',
          createTime: 1_700_000_000,
          lastLoginTime: 0,
          lastLoginIp: '',
        },
      ]),
    );

    expect(data[0]).toEqual([
      '账号',
      '姓名',
      '职位',
      '考勤工资',
      '实际工资',
      '开户行名称',
      '工资银行账号',
      '银行行号',
      '邮箱',
      '手机号',
      '性别',
      '项目',
      '角色',
      '状态',
      '注册时间',
      '最近登录',
      '最近登录 IP',
    ]);
    const row = data[1]!;
    expect(row[0]).toBe('zhangsan');
    expect(row[2]).toBe('工程师');
    expect(row[3]).toBe('8500');
    expect(row[4]).toBe('8200.5');
    expect(row[5]).toBe('工商银行XX支行');
    // 导出文件落地后不受系统管控：账号与行号只写脱敏值。
    expect(row[6]).toBe('**** **** **** 7890');
    expect(row[7]).toBe('********9996');
    expect(row[10]).toBe('男');
    expect(row[13]).toBe('停用');
    expect(row[15]).toBe(''); // 从未登录：留空，不印一个 1970
    expect(data[0]).not.toContain('密码');
  });

  it('导出文件带溯源水印：末尾一行备注，且再导入时被跳过', () => {
    const buffer = buildUserExportFile(
      [
        {
          username: 'zhangsan',
          nickname: '张三',
          position: '工程师',
          // 没定薪就留空：导出成空单元格，而不是 0
          attendanceSalary: null,
          actualSalary: 9000,
          bankName: '工商银行XX支行',
          bankAccount: '6222021234567890',
          bankCode: '102100099996',
          email: 'z@a.com',
          mobile: '13800138000',
          gender: 'male',
          departmentName: '技术部',
          roleNames: '普通用户',
          status: 'enable',
          createTime: 1_700_000_000,
          lastLoginTime: 0,
          lastLoginIp: '',
        },
      ],
      { operator: 'admin', exportedAt: '2026-11-28 10:00:00', traceId: 'trace-1' },
    );

    const data = readBack(buffer);
    const footer = String(data[data.length - 1]?.[0] ?? '');
    expect(footer.startsWith('#')).toBe(true);
    expect(footer).toContain('admin');
    expect(footer).toContain('trace-1');

    // 关键：`#` 开头的备注行不能被当成数据行，否则导出文件再也导不回来。
    const { rows: parsed, ignoredColumns } = parseUserImportFile(buffer);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.cells.username).toBe('zhangsan');
    // 没定薪的那一列导出为空，读回来也是空 —— 再导入时「空 = 不改」。
    expect(parsed[0]!.cells.attendanceSalary).toBe('');
    expect(parsed[0]!.cells.actualSalary).toBe('9000');
    // 导出文件带着 角色 / 状态 两列（只读信息），再导入时忽略但不报错。
    expect(ignoredColumns).toEqual(['角色', '状态']);
  });
});

describe('parseImportSalary', () => {
  it('空值 = 没填（null），不是 0', () => {
    expect(parseImportSalary('')).toBeNull();
    expect(parseImportSalary('   ')).toBeNull();
  });

  it('认常见的金额写法：整数、小数、千分位、带货币符号', () => {
    expect(parseImportSalary('8500')).toBe(8500);
    expect(parseImportSalary('8500.5')).toBe(8500.5);
    expect(parseImportSalary('8,500.00')).toBe(8500);
    expect(parseImportSalary('¥8,500')).toBe(8500);
    expect(parseImportSalary('￥8500.25')).toBe(8500.25);
    expect(parseImportSalary('0')).toBe(0);
  });

  it('格式不对返回 undefined（由调用方报错），不做静默取整', () => {
    expect(parseImportSalary('8500.555')).toBeUndefined();
    expect(parseImportSalary('8 500 元')).toBeUndefined();
    expect(parseImportSalary('-100')).toBeUndefined();
    expect(parseImportSalary('abc')).toBeUndefined();
    expect(parseImportSalary('1e9')).toBeUndefined();
  });

  it('超过 decimal(12,2) 上限的值拦下来', () => {
    expect(parseImportSalary('9999999999.99')).toBe(9999999999.99);
    expect(parseImportSalary('10000000000')).toBeUndefined();
  });
});

describe('normalizeImportStrategies', () => {
  it('缺省时全部走「跳过该行」', () => {
    expect(normalizeImportStrategies(undefined)).toEqual({
      onUsername: 'skip',
      onEmail: 'skip',
      onMobile: 'skip',
    });
  });

  it('只接受白名单里的值，脏值退回默认', () => {
    expect(
      normalizeImportStrategies({
        onUsername: 'update',
        onEmail: 'abort',
        onMobile: '爆炸',
      }),
    ).toEqual({ onUsername: 'update', onEmail: 'abort', onMobile: 'skip' });
  });

  it('邮箱 / 手机不接受「修改数据」（那样等于把资料塞给另一个账号）', () => {
    expect(normalizeImportStrategies({ onEmail: 'update', onMobile: 'update' })).toMatchObject({
      onEmail: 'skip',
      onMobile: 'skip',
    });
  });
});

describe('suggestImportUsername', () => {
  it('姓名拼音首字母小写 + 手机号后 4 位', () => {
    expect(suggestImportUsername('侯佳成', '13800001234')).toBe('hjc1234');
    expect(suggestImportUsername('张三', '138-0013-8000')).toBe('zs8000');
    // 四字姓名照样取四个首字母
    expect(suggestImportUsername('欧阳娜娜', '13912345678')).toBe('oynn5678');
  });

  it('非汉字字符按原字符取首字母，间隔号等符号被过滤掉', () => {
    expect(suggestImportUsername('欧阳·娜娜', '13912345678')).toBe('oynn5678');
    expect(suggestImportUsername('Tom Li', '13912345678')).toBe('tomli5678');
  });

  it('手机号不足 4 位时只剩姓名缩写（调用方负责拦下来）', () => {
    expect(suggestImportUsername('张三', '')).toBe('zs');
  });
});

describe('resolveImportUsername', () => {
  const cells = (patch: Partial<Record<ImportField, string>>): Record<ImportField, string> => ({
    username: '',
    nickname: '',
    idCard: '',
    position: '',
    bankName: '',
    bankAccount: '',
    bankCode: '',
    email: '',
    mobile: '',
    gender: '',
    department: '',
    ...patch,
  });

  it('手填账号优先，不做任何加工', () => {
    expect(resolveImportUsername(cells({ username: ' zhangsan ', nickname: '张三', mobile: '13800001234' }))).toEqual({
      value: 'zhangsan',
      generated: false,
      error: '',
    });
  });

  it('账号留空时按姓名 + 手机号生成', () => {
    expect(resolveImportUsername(cells({ nickname: '侯佳成', mobile: '13800001234' }))).toEqual({
      value: 'hjc1234',
      generated: true,
      error: '',
    });
  });

  it('缺姓名或缺手机号就报错，并说清缺什么', () => {
    expect(resolveImportUsername(cells({ mobile: '13800001234' })).error).toContain('没有填写姓名');
    expect(resolveImportUsername(cells({ nickname: '侯佳成', mobile: '138' })).error).toContain('手机号不足 4 位');
    expect(resolveImportUsername(cells({ nickname: '侯佳成', mobile: '138' })).value).toBe('');
  });

  it('生成结果不像账号时（姓名里没有可用字母）拦下来', () => {
    const result = resolveImportUsername(cells({ nickname: '★★', mobile: '13800001234' }));
    expect(result.value).toBe('');
    expect(result.error).toContain('请手动填写');
  });
});
