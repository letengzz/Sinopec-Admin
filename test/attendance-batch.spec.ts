import { describe, expect, it } from 'vitest';
import {
  buildAttendanceBatchItems,
  type AttendanceBatchCandidate,
  type AttendanceManualOverride,
} from '../app/utils/attendance';
import { normalizeWorkDate } from '../server/utils/auth/attendance-service';

/** 一天：自动值 8 小时、无加班，当前生效值默认等于自动值。 */
function day(
  workDate: string,
  autoHours = 8,
  autoOvertime = 0,
  overrides: Partial<AttendanceBatchCandidate> = {},
): AttendanceBatchCandidate {
  return { workDate, autoHours, autoOvertime, hours: autoHours, overtime: autoOvertime, ...overrides };
}

function drafts(entries: Record<string, AttendanceManualOverride>): Map<string, AttendanceManualOverride> {
  return new Map(Object.entries(entries));
}

describe('buildAttendanceBatchItems', () => {
  it('没动过的天不提交', () => {
    const rows = [day('2026-12-01'), day('2026-12-02')];
    const result = buildAttendanceBatchItems(
      rows,
      drafts({
        '2026-12-01': { hours: 8, overtime: 0 },
        '2026-12-02': { hours: 8, overtime: 0 },
      }),
    );
    expect(result).toEqual([]);
  });

  it('改成别的数就提交，只带改过的那几天', () => {
    const rows = [day('2026-12-01'), day('2026-12-02'), day('2026-12-03')];
    const result = buildAttendanceBatchItems(
      rows,
      drafts({
        '2026-12-01': { hours: 6, overtime: 0 },
        '2026-12-02': { hours: 8, overtime: 0 },
        '2026-12-03': { hours: 8, overtime: 1.5 },
      }),
    );
    expect(result).toEqual([
      { workDate: '2026-12-01', hours: 6, overtime: null },
      { workDate: '2026-12-03', hours: null, overtime: 1.5 },
    ]);
  });

  it('改成和自动值一样时存 null，不留「手动」标记', () => {
    // 那天原本人工填了 6 小时，用户又改回 8（自动值）
    const rows = [day('2026-12-01', 8, 0, { hours: 6 })];
    expect(
      buildAttendanceBatchItems(rows, drafts({ '2026-12-01': { hours: 8, overtime: 0 } })),
    ).toEqual([{ workDate: '2026-12-01', hours: null, overtime: null }]);
  });

  it('草稿留空 = 回到自动：按自动值提交 null', () => {
    const rows = [day('2026-12-01', 8, 2, { hours: 6, overtime: 2 })];
    expect(
      buildAttendanceBatchItems(rows, drafts({ '2026-12-01': { hours: null, overtime: null } })),
    ).toEqual([{ workDate: '2026-12-01', hours: null, overtime: null }]);
  });

  it('本来就没有人工值的天空着也不产生改动', () => {
    const rows = [day('2026-12-01')];
    expect(
      buildAttendanceBatchItems(rows, drafts({ '2026-12-01': { hours: null, overtime: null } })),
    ).toEqual([]);
  });

  it('草稿里没有的天（无考勤记录）直接忽略', () => {
    const rows = [day('2026-12-01')];
    const result = buildAttendanceBatchItems(
      rows,
      drafts({ '2026-12-01': { hours: 8, overtime: 0 }, '2026-12-05': { hours: 4, overtime: 0 } }),
    );
    expect(result).toEqual([]);
  });

  it('小数统一保留一位，浮点误差不算改动', () => {
    const rows = [day('2026-12-01', 7.7, 0)];
    expect(
      buildAttendanceBatchItems(rows, drafts({ '2026-12-01': { hours: 7.7000001, overtime: 0 } })),
    ).toEqual([]);
    expect(
      buildAttendanceBatchItems(rows, drafts({ '2026-12-01': { hours: 7.75, overtime: 0 } })),
    ).toEqual([{ workDate: '2026-12-01', hours: 7.8, overtime: null }]);
  });

  it('只调整加班时工时保持自动', () => {
    const rows = [day('2026-12-01', 8, 0)];
    expect(
      buildAttendanceBatchItems(rows, drafts({ '2026-12-01': { hours: 8, overtime: 3 } })),
    ).toEqual([{ workDate: '2026-12-01', hours: null, overtime: 3 }]);
  });
});

describe('normalizeWorkDate', () => {
  it('正常日期原样返回，前后空格去掉', () => {
    expect(normalizeWorkDate(' 2026-12-01 ')).toBe('2026-12-01');
    expect(normalizeWorkDate('2024-02-29')).toBe('2024-02-29');
  });

  it('形状不对的日期直接拒绝', () => {
    expect(() => normalizeWorkDate('2026-1-1')).toThrow('考勤日期格式不正确');
    expect(() => normalizeWorkDate('')).toThrow('考勤日期格式不正确');
    expect(() => normalizeWorkDate(20261201)).toThrow('考勤日期格式不正确');
  });

  it('形状对但不存在的一天要拒绝：否则会写成 0000-00-00', () => {
    expect(() => normalizeWorkDate('2026-13-40')).toThrow('考勤日期不正确');
    expect(() => normalizeWorkDate('2026-02-30')).toThrow('考勤日期不正确');
    expect(() => normalizeWorkDate('2025-02-29')).toThrow('考勤日期不正确');
  });
});
