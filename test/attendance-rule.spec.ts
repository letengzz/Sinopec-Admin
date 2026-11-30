import { describe, expect, it } from 'vitest';
import {
  anchorIndexOf,
  annotatePunches,
  buildHalves,
  judgeAttendanceDay,
  resolveDayHours,
  roundOvertimeMinutes,
  toHours,
  toMinutes,
  type AttendanceRuleSettings,
} from '../app/utils/attendance';

/** 默认设置：08:30 / 12:00 / 13:30 / 18:00，迟到 10 分钟、下班早退 15 分钟。 */
function settings(overrides: Partial<AttendanceRuleSettings> = {}): AttendanceRuleSettings {
  return {
    rules: [
      { time: '08:30', late: 10, early: 0 },
      { time: '12:00', late: 0, early: 10 },
      { time: '13:30', late: 10, early: 0 },
      { time: '18:00', late: 0, early: 15 },
    ],
    singlePunchCounts: false,
    missingMiddleCounts: false,
    middleOnlyCounts: false,
    ...overrides,
  };
}

describe('judgeAttendanceDay', () => {
  it('没有任何打卡就是缺卡', () => {
    expect(judgeAttendanceDay([], settings())).toMatchObject({
      status: 'missing',
      checkIn: '',
      checkOut: '',
    });
  });

  it('只有一次打卡：默认不算，勾选后按半天', () => {
    expect(judgeAttendanceDay(['09:00'], settings()).status).toBe('missing');
    expect(judgeAttendanceDay(['09:00'], settings({ singlePunchCounts: true })).status).toBe('half');
  });

  it('四段齐全就是正常，首末时间取最早与最晚', () => {
    const result = judgeAttendanceDay(['08:25', '12:02', '13:20', '18:05'], settings());
    expect(result.status).toBe('normal');
    expect(result.checkIn).toBe('08:25');
    expect(result.checkOut).toBe('18:05');
    expect(result.punches).toEqual(['08:25', '12:02', '13:20', '18:05']);
  });

  it('迟到超过允许分钟数算迟到', () => {
    expect(judgeAttendanceDay(['09:00', '12:02', '13:20', '18:05'], settings()).status).toBe('late');
    // 08:40 正好在 10 分钟容错内，不算迟到
    expect(judgeAttendanceDay(['08:40', '12:02', '13:20', '18:05'], settings()).status).toBe('normal');
  });

  it('早于下班容错时间算早退', () => {
    expect(judgeAttendanceDay(['08:25', '12:02', '13:20', '17:30'], settings()).status).toBe('early');
    // 17:45 正好是 18:00 前 15 分钟，不算早退
    expect(judgeAttendanceDay(['08:25', '12:02', '13:20', '17:45'], settings()).status).toBe('normal');
  });

  it('只有上班 + 下班（缺中午两段）：默认半天，勾选后算一天', () => {
    expect(judgeAttendanceDay(['08:25', '18:05'], settings()).status).toBe('half');
    expect(
      judgeAttendanceDay(['08:25', '18:05'], settings({ missingMiddleCounts: true })).status,
    ).toBe('normal');
  });

  it('只有上午下班 + 下午上班：默认缺卡，勾选后按半天', () => {
    expect(judgeAttendanceDay(['11:31', '13:20'], settings()).status).toBe('missing');
    expect(
      judgeAttendanceDay(['11:31', '13:20'], settings({ middleOnlyCounts: true })).status,
    ).toBe('half');
  });

  it('缺上午上班或下午下班任一端都算半天', () => {
    expect(judgeAttendanceDay(['08:25', '12:02'], settings()).status).toBe('half');
    expect(judgeAttendanceDay(['13:20', '18:05'], settings()).status).toBe('half');
    expect(judgeAttendanceDay(['08:25', '13:20'], settings()).status).toBe('half');
  });

  it('打卡次数多也不会被判成一天以外的结论', () => {
    const result = judgeAttendanceDay(
      ['06:30', '11:31', '12:57', '13:23', '17:57', '18:02', '19:03'],
      settings(),
    );
    expect(result.status).toBe('normal');
  });

  it('时间在相邻锚点中点右侧，归下一段（11:31 算上午下班）', () => {
    const anchors = ['08:30', '12:00', '13:30', '18:00'].map(toMinutes);
    expect(anchorIndexOf(toMinutes('10:00'), anchors)).toBe(0);
    expect(anchorIndexOf(toMinutes('11:31'), anchors)).toBe(1);
    expect(anchorIndexOf(toMinutes('13:20'), anchors)).toBe(2);
    expect(anchorIndexOf(toMinutes('18:01'), anchors)).toBe(3);
  });
});

describe('工时计算', () => {
  it('四段齐全等于标准工时 8 小时', () => {
    const result = judgeAttendanceDay(['08:25', '12:02', '13:20', '18:05'], settings());
    expect(result.halves.map((half) => half.key)).toEqual(['morning', 'afternoon']);
    expect(result.hours).toBe(8);
  });

  it('早到、晚走不虚增工时（按标准时长封顶）', () => {
    expect(judgeAttendanceDay(['07:30', '12:00', '13:30', '20:00'], settings()).hours).toBe(8);
  });

  it('早退按实际打卡算：17:30 下班只剩 7.7 小时', () => {
    expect(judgeAttendanceDay(['08:25', '12:02', '13:20', '17:30'], settings()).hours).toBe(7.7);
  });

  it('只有上午半天就有 3.5 小时', () => {
    const result = judgeAttendanceDay(['08:25', '12:02'], settings());
    expect(result.hours).toBe(3.5);
    expect(result.halves).toHaveLength(1);
  });

  it('缺中间两段时按「首末时长 − 午休」兜底算一整天', () => {
    const result = judgeAttendanceDay(['08:25', '18:05'], settings());
    expect(result.halves[0]?.key).toBe('full');
    expect(result.hours).toBe(8);
  });

  it('只有中间两段、没有上下班打卡，算不出工时', () => {
    expect(judgeAttendanceDay(['11:31', '13:20'], settings()).hours).toBe(0);
  });

  it('没有打卡就没有工时', () => {
    expect(judgeAttendanceDay([], settings()).hours).toBe(0);
  });

  it('分钟折小时保留一位小数', () => {
    expect(toHours(0)).toBe(0);
    expect(toHours(210)).toBe(3.5);
    expect(toHours(203)).toBe(3.4);
  });

  it('重复打卡取该段最早上班、最晚下班', () => {
    const halves = buildHalves(['08:35', '08:20', '12:00', '12:10'], settings());
    expect(halves[0]).toMatchObject({ start: '08:20', end: '12:10' });
  });
});

/** 只调「下午下班」这一行的两个容错分钟。 */
function tuneEnd(late: number, early: number): AttendanceRuleSettings {
  const base = settings();
  return {
    ...base,
    rules: base.rules.map((rule, index) => (index === 3 ? { ...rule, late, early } : rule)),
  };
}

describe('加班计算（按半小时记账）', () => {
  it('整半点不动，工时仍按标准封顶', () => {
    const result = judgeAttendanceDay(['08:25', '12:02', '13:20', '19:30'], settings());
    expect(result.hours).toBe(8);
    expect(result.overtime).toMatchObject({
      start: '18:00',
      end: '19:30',
      actual: '19:30',
      minutes: 90,
      hours: 1.5,
    });
  });

  it('零头在「允许迟到」内就抹掉：19:40、迟到 20 → 记到 19:30', () => {
    const result = judgeAttendanceDay(['08:25', '12:02', '13:20', '19:40'], tuneEnd(20, 15));
    expect(result.overtime).toMatchObject({
      end: '19:30',
      actual: '19:40',
      minutes: 90,
      hours: 1.5,
    });
  });

  it('快到下一半点且在「允许早退」内就补满：19:54、早退 15 → 记到 20:00', () => {
    const result = judgeAttendanceDay(['08:25', '12:02', '13:20', '19:54'], tuneEnd(20, 15));
    expect(result.overtime).toMatchObject({
      end: '20:00',
      actual: '19:54',
      minutes: 120,
      hours: 2,
    });
  });

  it('默认容错下 18:05 晚走不产生加班', () => {
    expect(judgeAttendanceDay(['08:25', '12:02', '13:20', '18:05'], settings()).overtime).toBeNull();
  });

  it('两个容错都不覆盖时按四舍五入：19:47 → 2 小时，19:42 → 1.5 小时', () => {
    expect(judgeAttendanceDay(['08:25', '12:02', '13:20', '19:47'], tuneEnd(0, 0)).overtime?.hours).toBe(2);
    expect(judgeAttendanceDay(['08:25', '12:02', '13:20', '19:42'], tuneEnd(0, 0)).overtime?.hours).toBe(1.5);
  });

  it('不到下班时间、单次打卡、没有打卡都不算加班', () => {
    expect(judgeAttendanceDay(['08:25', '12:02', '13:20', '17:50'], settings()).overtime).toBeNull();
    expect(judgeAttendanceDay(['08:25', '12:02', '13:20', '18:00'], settings()).overtime).toBeNull();
    expect(judgeAttendanceDay(['21:00'], settings({ singlePunchCounts: true })).overtime).toBeNull();
    expect(judgeAttendanceDay([], settings()).overtime).toBeNull();
  });

  it('半天（缺上午打卡）也照算加班', () => {
    const result = judgeAttendanceDay(['13:20', '21:00'], settings());
    expect(result.status).toBe('half');
    expect(result.overtime).toMatchObject({ minutes: 180, hours: 3 });
  });
});

describe('roundOvertimeMinutes', () => {
  it('容错内抹零', () => {
    expect(roundOvertimeMinutes(100, 20, 15)).toBe(90);
  });

  it('容错内补满', () => {
    expect(roundOvertimeMinutes(114, 20, 15)).toBe(120);
  });

  it('两个容错都放不住时四舍五入到最近半点', () => {
    expect(roundOvertimeMinutes(100, 0, 0)).toBe(90);
    expect(roundOvertimeMinutes(107, 0, 0)).toBe(120);
  });

  it('不足半小时且能抹掉就是 0', () => {
    expect(roundOvertimeMinutes(10, 20, 15)).toBe(0);
    expect(roundOvertimeMinutes(0, 0, 0)).toBe(0);
    expect(roundOvertimeMinutes(-30, 0, 0)).toBe(0);
  });
});

describe('逐次打卡标注', () => {
  it('上班看迟到、下班看早退，容错内算正常', () => {
    const notes = annotatePunches(['08:40', '17:45'], settings());
    expect(notes.map((note) => note.state)).toEqual(['ok', 'ok']);
  });

  it('超过容错给出偏差分钟数', () => {
    const notes = annotatePunches(['09:00', '17:30'], settings());
    expect(notes).toMatchObject([
      { time: '09:00', anchor: 0, state: 'late', offset: 30 },
      { time: '17:30', anchor: 3, state: 'early', offset: 30 },
    ]);
  });

  it('中间段的迟到 / 早退也按各自容错判定', () => {
    const notes = annotatePunches(['11:40', '13:45'], settings());
    expect(notes).toMatchObject([
      { anchor: 1, state: 'early', offset: 20 },
      { anchor: 2, state: 'late', offset: 15 },
    ]);
  });
});

describe('手动时长覆盖', () => {
  const full = judgeAttendanceDay(['08:25', '12:02', '13:20', '19:30'], settings());

  it('没有人工值时用工时和加班自动结果', () => {
    expect(resolveDayHours(full, null)).toEqual({
      hours: 8,
      overtime: 1.5,
      hoursManual: false,
      overtimeManual: false,
    });
  });

  it('人工工时优先，加班仍按自动值', () => {
    expect(resolveDayHours(full, { hours: 6, overtime: null })).toMatchObject({
      hours: 6,
      overtime: 1.5,
      hoursManual: true,
      overtimeManual: false,
    });
  });

  it('人工加班优先，可以改到 0', () => {
    expect(resolveDayHours(full, { hours: null, overtime: 0 })).toMatchObject({
      hours: 8,
      overtime: 0,
      hoursManual: false,
      overtimeManual: true,
    });
  });

  it('没有自动加班时也能手工补加班', () => {
    const normal = judgeAttendanceDay(['08:25', '12:02', '13:20', '18:00'], settings());
    expect(normal.overtime).toBeNull();
    expect(resolveDayHours(normal, { hours: null, overtime: 2 })).toMatchObject({
      overtime: 2,
      overtimeManual: true,
    });
  });

  it('缺卡日没有自动工时，人工值照样生效', () => {
    const missing = judgeAttendanceDay([], settings());
    expect(resolveDayHours(missing, { hours: 4, overtime: null })).toMatchObject({
      hours: 4,
      hoursManual: true,
    });
  });
});
