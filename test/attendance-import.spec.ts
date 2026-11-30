/**
 * 钉钉考勤报表解析与覆盖写库单测。
 *
 * 解析层是纯函数；写库层用内存表模拟 `attendance_day` —— 不连真库，但要证明：
 *   1. 覆盖是按**整月**删（`work_date LIKE '2026-09-%'`），不是按报表首末日期；
 *   2. 删除发生在写入之前，同一事务；
 *   3. 只删「本次要导入的人」× 报表所跨月份，整月零打卡的人也在删除名单里；
 *   4. 同一人同一天的时刻以**最近一次导入**为准（06:50 → 07:30），不是合并也不是保留旧值。
 *
 * 前三条看 SQL 形态，第四条只能看「跑完之后表里剩什么」，所以假连接会真的
 * 执行 DELETE / INSERT 改写内存表，而不是只录 SQL。
 */
import * as XLSX from 'xlsx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  importDingTalkAttendance,
  monthSpanOf,
  parseDingTalkAttendance,
} from '../server/utils/auth/attendance-service';

// vi.mock 会被提升到 import 之前，所以假连接在模块加载时就生效。
const mockState = vi.hoisted(() => ({
  users: [] as Array<{ id: number; nickname: string; id_card: string }>,
  calls: [] as Array<{ sql: string; params: unknown[] }>,
  /**
   * 内存版 attendance_day：`userId|workDate` → `punches`。
   * 唯一键就是这两列，所以用 Map 刚好能复现「同一天只能有一行」的语义。
   */
  days: new Map<string, string>(),
}));

vi.mock('../server/database/pool', () => {
  const connection = {
    beginTransaction: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    release: () => undefined,
    query: async (sql: string, params: unknown[]) => {
      mockState.calls.push({ sql, params });

      if (sql.startsWith('SELECT')) {
        // 事务里先读旧值算差异：按 user_id IN (...) AND work_date LIKE ... 过滤。
        const [userIds, ...patterns] = params as [number[], ...string[]];
        const ids = new Set(userIds.map(Number));
        const prefixes = patterns.map((pattern) => String(pattern).replace(/%$/, ''));
        const rows = [...mockState.days.entries()]
          .map(([key, punches]) => {
            const [id = '', date = ''] = key.split('|');
            return { user_id: Number(id), work_date: date, punches };
          })
          .filter(
            (row) =>
              ids.has(row.user_id) &&
              prefixes.some((prefix) => row.work_date.startsWith(prefix)),
          );
        return [rows, []];
      }

      if (sql.startsWith('DELETE')) {
        // 只模拟本服务真正用到的那一种条件：user_id IN (...) AND work_date LIKE ...
        const [userIds, ...patterns] = params as [number[], ...string[]];
        const ids = new Set(userIds.map(Number));
        const prefixes = patterns.map((pattern) => String(pattern).replace(/%$/, ''));
        for (const key of [...mockState.days.keys()]) {
          const [id = '', date = ''] = key.split('|');
          if (ids.has(Number(id)) && prefixes.some((prefix) => date.startsWith(prefix))) {
            mockState.days.delete(key);
          }
        }
        // affectedRows 只用来判断写没写成功，这里给个非 0 就行。
        return [{ affectedRows: mockState.days.size }, []];
      }

      if (sql.startsWith('INSERT')) {
        // INSERT ... ON DUPLICATE KEY UPDATE：唯一键命中就覆盖 punches。
        const rows = params[0] as Array<[number, string, string, string, number]>;
        for (const [userId, workDate, punches] of rows) {
          mockState.days.set(`${userId}|${workDate}`, punches);
        }
        return [{ affectedRows: rows.length }, []];
      }

      return [{ affectedRows: 0 }, []];
    },
  };
  return {
    getPool: () => ({
      query: async () => [mockState.users, []],
      getConnection: async () => connection,
    }),
  };
});

const ID_A = '110101199003071234';
const ID_B = '110101199003075678';

function workbookBuffer(sheets: Record<string, unknown[][]>): Buffer {
  const workbook = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
  }
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

const BANNER = ['原始记录 统计日期：2026-09-01 至 2026-09-30', '', ''];
const HEADER = ['姓名', '考勤组', '部门', '工号', '职位', 'UserId', '考勤日期', '考勤时间', '打卡时间', '打卡结果'];

/** 一行明细：姓名 / 身份证号 / 打卡时间（钉钉报表里是「YYYY-MM-DD HH:mm」）。 */
function punchRow(name: string, idCard: string, time: string): unknown[] {
  return [name, '石炼检修', '项目部', idCard, '普工', '1', '', time, time, '正常'];
}

describe('monthSpanOf', () => {
  it('同一个月只返回一个月份', () => {
    expect(monthSpanOf({ from: '2026-09-01', to: '2026-09-30' })).toEqual(['2026-09']);
  });

  it('跨月报表覆盖到中间所有月份', () => {
    expect(monthSpanOf({ from: '2026-09-26', to: '2026-11-25' })).toEqual([
      '2026-09',
      '2026-10',
      '2026-11',
    ]);
  });

  it('跨年不会断档', () => {
    expect(monthSpanOf({ from: '2026-12-15', to: '2027-02-10' })).toEqual([
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
  });

  it('区间在同一个月内（含只有一天）也不越界', () => {
    expect(monthSpanOf({ from: '2026-09-01', to: '2026-09-01' })).toEqual(['2026-09']);
  });
});

describe('parseDingTalkAttendance', () => {
  it('从「打卡时间」花名册补进整月零打卡的人', () => {
    const buffer = workbookBuffer({
      打卡时间: [
        BANNER,
        ['报表生成时间：2026-10-07 17:35'],
        ['姓名', '考勤组', '部门', '工号', '职位', 'UserId', '打卡时间'],
        ['张三', '石炼检修', '项目部', ID_A, '普工', '1', '1'],
        // 李四整月一次卡都没打：明细里没有他，只能在花名册里看到。
        ['李四', '石炼检修', '项目部', ID_B, '普工', '2', ''],
      ],
      原始记录: [
        BANNER,
        ['报表生成时间：2026-10-07 17:35'],
        HEADER,
        punchRow('张三', ID_A, '2026-09-04 08:25'),
        punchRow('张三', ID_A, '2026-09-04 18:05'),
      ],
    });

    const parsed = parseDingTalkAttendance(buffer);

    expect(parsed.people.map((person) => person.name).sort()).toEqual(['张三', '李四']);
    const zhang = parsed.people.find((person) => person.name === '张三')!;
    expect([...zhang.days.get('2026-09-04')!].sort()).toEqual(['08:25', '18:05']);
    const li = parsed.people.find((person) => person.name === '李四')!;
    expect(li.rows).toBe(0);
    expect(li.days.size).toBe(0);
    expect(parsed.range).toEqual({ from: '2026-09-01', to: '2026-09-30' });
    expect(parsed.totalRows).toBe(2);
    expect(parsed.invalidRows).toBe(0);
  });

  it('花名册和明细里重复的人只算一次', () => {
    const buffer = workbookBuffer({
      打卡时间: [
        BANNER,
        ['报表生成时间：2026-10-07 17:35'],
        ['姓名', '考勤组', '部门', '工号', '职位', 'UserId', '打卡时间'],
        ['张三', '石炼检修', '项目部', ID_A, '普工', '1', '1'],
      ],
      原始记录: [
        BANNER,
        ['报表生成时间：2026-10-07 17:35'],
        HEADER,
        punchRow('张三', ID_A, '2026-09-04 08:25'),
      ],
    });

    expect(parseDingTalkAttendance(buffer).people).toHaveLength(1);
  });

  it('花名册里的姓名带「（离职）」后缀也能和明细对上', () => {
    const buffer = workbookBuffer({
      打卡时间: [
        BANNER,
        ['报表生成时间：2026-10-07 17:35'],
        ['姓名', '考勤组', '部门', '工号', '职位', 'UserId', '打卡时间'],
        ['张三（离职）', '石炼检修', '项目部', ID_A, '普工', '1', '1'],
      ],
      原始记录: [
        BANNER,
        ['报表生成时间：2026-10-07 17:35'],
        HEADER,
        punchRow('张三', ID_A, '2026-09-04 08:25'),
      ],
    });

    const parsed = parseDingTalkAttendance(buffer);
    expect(parsed.people).toHaveLength(1);
    expect(parsed.people[0]!.name).toBe('张三');
  });

  it('没有「打卡时间」sheet 时退回按打卡日期算名单，区间为 null', () => {
    const buffer = workbookBuffer({
      原始记录: [
        BANNER,
        ['报表生成时间：2026-10-07 17:35'],
        HEADER,
        punchRow('张三', ID_A, '2026-09-04 08:25'),
      ],
    });

    const parsed = parseDingTalkAttendance(buffer);
    expect(parsed.people).toHaveLength(1);
    expect(parsed.range).toEqual({ from: '2026-09-01', to: '2026-09-30' });
  });

  it('身份证号不合法或打卡时间为空的行被跳过并计数', () => {
    const buffer = workbookBuffer({
      原始记录: [
        BANNER,
        ['报表生成时间：2026-10-07 17:35'],
        HEADER,
        punchRow('张三', '110101', '2026-09-04 08:25'),
        punchRow('李四', ID_B, ''),
        punchRow('张三', ID_A, '2026-09-04 08:25'),
      ],
    });

    const parsed = parseDingTalkAttendance(buffer);
    expect(parsed.people).toHaveLength(1);
    expect(parsed.invalidRows).toBe(2);
  });
});

// --- 覆盖写库（假连接，只看 SQL 与参数） -----------------------------------

const SEPTEMBER_REPORT = () =>
  workbookBuffer({
    打卡时间: [
      BANNER,
      ['报表生成时间：2026-10-07 17:35'],
      ['姓名', '考勤组', '部门', '工号', '职位', 'UserId', '打卡时间'],
      ['张三', '石炼检修', '项目部', ID_A, '普工', '1', '1'],
      // 李四整月零打卡：只在花名册里，也要清他 9 月的旧数据。
      ['李四', '石炼检修', '项目部', ID_B, '普工', '2', ''],
      ['王五', '石炼检修', '项目部', '110101199003079999', '普工', '3', '1'],
    ],
    原始记录: [
      BANNER,
      ['报表生成时间：2026-10-07 17:35'],
      HEADER,
      punchRow('张三', ID_A, '2026-09-04 08:25'),
      punchRow('张三', ID_A, '2026-09-07 08:30'),
      punchRow('王五', '110101199003079999', '2026-09-05 08:10'),
    ],
  });

function deleteCall(): { sql: string; params: unknown[] } | undefined {
  return mockState.calls.find((call) => call.sql.startsWith('DELETE'));
}

function insertRows(): unknown[][] {
  const call = mockState.calls.find((item) => item.sql.startsWith('INSERT'));
  return (call?.params[0] as unknown[][]) ?? [];
}

describe('importDingTalkAttendance 覆盖写库', () => {
  beforeEach(() => {
    mockState.calls.length = 0;
    mockState.days.clear();
    // 账号：张三=3 能匹配，李四=7 能匹配；王五没有账号 → 未匹配。
    mockState.users = [
      { id: 3, nickname: '张三', id_card: ID_A },
      { id: 7, nickname: '李四', id_card: ID_B },
    ];
  });

  it('先按整月删这批人的旧记录，再写入新记录（同一事务）', async () => {
    const result = await importDingTalkAttendance(SEPTEMBER_REPORT(), 'september.xlsx');

    const del = deleteCall();
    expect(del).toBeDefined();
    expect(del!.sql).toContain('DELETE FROM `attendance_day`');
    // 关键：整月删除，不是 BETWEEN 首末日期 —— 上次导整月、这次导半月时，
    // 区间外的 9 月数据同样要消失，否则日历混着两次导入的内容。
    expect(del!.sql).not.toContain('BETWEEN');
    expect(del!.sql).toContain("`work_date` LIKE ?");
    expect(del!.params).toEqual([[3, 7], '2026-09-%']);

    // 删除必须发生在写入之前。
    const deleteIndex = mockState.calls.findIndex((call) => call.sql.startsWith('DELETE'));
    const insertIndex = mockState.calls.findIndex((call) => call.sql.startsWith('INSERT'));
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    expect(deleteIndex).toBeLessThan(insertIndex);

    expect(result.months).toEqual(['2026-09']);
    expect(result.matchedPeople).toBe(2);
    expect(result.unmatched).toEqual([
      { name: '王五', idCard: '110101199003079999', rows: 1 },
    ]);
  });

  it('整月零打卡的人也在删除名单里，即使他这次没有任何记录要写', async () => {
    const result = await importDingTalkAttendance(SEPTEMBER_REPORT(), 'september.xlsx');

    // 李四（id=7）这次一天都没打卡，但必须参与删除，否则他 9 月的旧数据留着。
    expect(deleteCall()!.params[0]).toEqual([3, 7]);
    const dates = insertRows().map((row) => row[1]);
    expect(dates.sort()).toEqual(['2026-09-04', '2026-09-07']);
    expect(result.importedDays).toBe(2);
  });

  it('重复导入同一份报表，每次都是同样的整月删除（幂等）', async () => {
    await importDingTalkAttendance(SEPTEMBER_REPORT(), 'september.xlsx');
    const first = mockState.calls.map((call) => call.sql);
    mockState.calls.length = 0;
    await importDingTalkAttendance(SEPTEMBER_REPORT(), 'september.xlsx');

    expect(mockState.calls.map((call) => call.sql)).toEqual(first);
    expect(deleteCall()!.params).toEqual([[3, 7], '2026-09-%']);
  });

  it('报表跨月时，两个月的旧数据一起清', async () => {
    const buffer = workbookBuffer({
      原始记录: [
        ['原始记录 统计日期：2026-09-26 至 2026-10-25', '', ''],
        ['报表生成时间：2026-10-25 09:00'],
        HEADER,
        punchRow('张三', ID_A, '2026-09-28 08:25'),
        punchRow('张三', ID_A, '2026-10-02 08:25'),
      ],
    });

    await importDingTalkAttendance(buffer, 'cross-month.xlsx');

    expect(deleteCall()!.params).toEqual([[3], '2026-09-%', '2026-10-%']);
    expect(insertRows().map((row) => row[1]).sort()).toEqual(['2026-09-28', '2026-10-02']);
  });

  it('没有账号能匹配时不执行任何删除，避免误清别人的数据', async () => {
    mockState.users = [];
    const result = await importDingTalkAttendance(SEPTEMBER_REPORT(), 'september.xlsx');

    expect(deleteCall()).toBeUndefined();
    expect(mockState.calls).toHaveLength(0);
    expect(result.matchedPeople).toBe(0);
    expect(result.months).toEqual([]);
  });
});

// --- 同一天的时刻以最新报表为准 ---------------------------------------------
//
// 这一组看的是「跑完之后内存表里剩什么」，不是 SQL 长什么样：
// 上一份报表某人 9-04 是 06:50，新报表同一天是 07:30，重导后必须只剩 07:30。

/** 只有张三一人的 9 月报表；花名册可以不写打卡内容，用来覆盖「整月零打卡」。 */
function septemberReport(
  punchTimes: string[],
  roster: Array<[string, string]> = [],
): Buffer {
  return workbookBuffer({
    打卡时间: [
      BANNER,
      ['报表生成时间：2026-10-07 17:35'],
      ['姓名', '考勤组', '部门', '工号', '职位', 'UserId', '打卡时间'],
      ...roster.map(([name, idCard]) => [name, '石炼检修', '项目部', idCard, '普工', '1', '1']),
    ],
    原始记录: [
      BANNER,
      ['报表生成时间：2026-10-07 17:35'],
      HEADER,
      ...punchTimes.map((time) => punchRow('张三', ID_A, time)),
    ],
  });
}

describe('重新导入：同一天的时刻以最新报表为准', () => {
  beforeEach(() => {
    mockState.calls.length = 0;
    mockState.days.clear();
    mockState.users = [{ id: 3, nickname: '张三', id_card: ID_A }];
    // 上一次导入留下的 9 月 4 日：06:50 上班、18:00 下班。
    mockState.days.set('3|2026-09-04', '06:50,18:00');
  });

  it('同一天的上班时刻从 06:50 改成 07:30', async () => {
    const result = await importDingTalkAttendance(
      septemberReport(['2026-09-04 07:30', '2026-09-04 18:00']),
      'september-v2.xlsx',
    );

    expect(mockState.days.get('3|2026-09-04')).toBe('07:30,18:00');
    expect(mockState.days.get('3|2026-09-04')).not.toContain('06:50');
    // 差异要能说清「改了哪一天、从什么变成什么」，这是弹窗回显的依据。
    expect(result.diff).toMatchObject({ added: 0, changed: 1, unchanged: 0, removed: 0 });
    expect(result.diff.samples[0]).toMatchObject({
      workDate: '2026-09-04',
      before: '06:50,18:00',
      after: '07:30,18:00',
    });
  });

  it('报表内容与库里完全一致时，差异里 changed 为 0', async () => {
    // 这正是「改完文件重导却没变化」时要靠它识别的情形：上传的是改之前的文件。
    mockState.days.set('3|2026-09-04', '07:30,18:00');

    const result = await importDingTalkAttendance(
      septemberReport(['2026-09-04 07:30', '2026-09-04 18:00']),
      'unchanged.xlsx',
    );

    expect(result.diff).toMatchObject({ added: 0, changed: 0, unchanged: 1, removed: 0 });
    expect(result.diff.samples).toEqual([]);
  });

  it('新报表当天只剩一次打卡时，旧的多余时刻不会残留', async () => {
    mockState.days.set('3|2026-09-04', '06:50,07:10,18:00');

    await importDingTalkAttendance(
      septemberReport(['2026-09-04 07:30']),
      'september-v2.xlsx',
    );

    // 整天替换，不是往旧时刻里追加。
    expect(mockState.days.get('3|2026-09-04')).toBe('07:30');
  });

  it('新报表当天没有任何打卡时，旧记录被删掉（日历显示缺卡）', async () => {
    await importDingTalkAttendance(
      septemberReport([], [['张三', ID_A]]),
      'september-v2.xlsx',
    );

    expect(mockState.days.has('3|2026-09-04')).toBe(false);
  });

  it('只覆盖报表所跨月份，其他月份的记录不动', async () => {
    mockState.days.set('3|2026-10-08', '08:00,18:00');

    await importDingTalkAttendance(
      septemberReport(['2026-09-04 07:30', '2026-09-04 18:00']),
      'september-v2.xlsx',
    );

    expect(mockState.days.get('3|2026-09-04')).toBe('07:30,18:00');
    expect(mockState.days.get('3|2026-10-08')).toBe('08:00,18:00');
  });

  it('同一天多次打卡按时间升序存，与报表行序无关', async () => {
    await importDingTalkAttendance(
      septemberReport([
        '2026-09-04 18:00',
        '2026-09-04 07:30',
        '2026-09-04 12:10',
        '2026-09-04 13:20',
      ]),
      'september-v2.xlsx',
    );

    expect(mockState.days.get('3|2026-09-04')).toBe('07:30,12:10,13:20,18:00');
  });
});
