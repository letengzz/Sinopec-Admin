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
import {
  normalizeAttendanceSettings,
  parseAttendanceSettings,
} from '../server/utils/auth/attendance-rule-settings';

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
    lateStayCounts: false,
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

describe('缺中间打卡按一天计', () => {
  const withMiddle = settings({ missingMiddleCounts: true });

  it('缺上午下班：状态一天，工时补足 8 小时', () => {
    const result = judgeAttendanceDay(['08:25', '13:20', '18:05'], withMiddle);
    expect(result.status).toBe('normal');
    expect(result.halves).toHaveLength(1);
    expect(result.halves[0]).toMatchObject({ key: 'full', start: '08:25', end: '18:05' });
    expect(result.hours).toBe(8);
  });

  it('缺下午上班：同样算一天，工时 8 小时', () => {
    const result = judgeAttendanceDay(['08:25', '12:02', '18:05'], withMiddle);
    expect(result.status).toBe('normal');
    expect(result.hours).toBe(8);
  });

  it('两段都缺也按一天算', () => {
    expect(judgeAttendanceDay(['08:25', '18:05'], withMiddle)).toMatchObject({
      status: 'normal',
      hours: 8,
    });
  });

  it('不勾选时缺一段仍按半天，工时只算在岗的那一段', () => {
    const result = judgeAttendanceDay(['08:25', '13:20', '18:05'], settings());
    expect(result.status).toBe('half');
    expect(result.hours).toBe(4.5);
  });

  it('按一天计不吃掉迟到 / 早退：17:00 下班仍判早退，工时 7.1', () => {
    const result = judgeAttendanceDay(['08:25', '13:20', '17:00'], withMiddle);
    expect(result.status).toBe('early');
    expect(result.hours).toBe(7.1);
  });

  it('早退在容错内则整天满额 8 小时', () => {
    const result = judgeAttendanceDay(['08:25', '13:20', '17:45'], withMiddle);
    expect(result.status).toBe('normal');
    expect(result.hours).toBe(8);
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

  it('缺中间一段但按一天计时，工时按整天补足', () => {
    const result = judgeAttendanceDay(['08:25', '13:20', '18:05'], settings({ missingMiddleCounts: true }));
    expect(result.halves).toHaveLength(1);
    expect(result.halves[0]).toMatchObject({ key: 'full', start: '08:25', end: '18:05' });
    expect(result.hours).toBe(8);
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

/** 现场那套设置：上午 07:00–11:30、下午 13:00–17:30，迟到容错 20、早退容错 10。 */
function fieldSettings(): AttendanceRuleSettings {
  return {
    rules: [
      { time: '07:00', late: 20, early: 0 },
      { time: '11:30', late: 0, early: 10 },
      { time: '13:00', late: 20, early: 0 },
      { time: '17:30', late: 0, early: 10 },
    ],
    singlePunchCounts: false,
    missingMiddleCounts: false,
    middleOnlyCounts: false,
    lateStayCounts: false,
  };
}

describe('容错内的偏差不扣工时', () => {
  it('07:03–11:29（迟到 3 分、早走 1 分）记满 4.5 小时，不是 4.4', () => {
    const result = judgeAttendanceDay(['07:03', '11:29'], fieldSettings());
    expect(result.hours).toBe(4.5);
    expect(result.halves[0]).toMatchObject({ start: '07:03', end: '11:29', minutes: 270 });
  });

  it('迟到超过容错才按实际时间扣：07:25 只剩 4.1 小时', () => {
    expect(judgeAttendanceDay(['07:25', '11:29'], fieldSettings()).hours).toBe(4.1);
  });

  it('早退超过容错才按实际时间扣：11:15 只剩 4.3 小时', () => {
    expect(judgeAttendanceDay(['07:03', '11:15'], fieldSettings()).hours).toBe(4.3);
  });

  it('四段都在容错内就是满额 9 小时', () => {
    const result = judgeAttendanceDay(['07:05', '11:25', '13:05', '17:25'], fieldSettings());
    expect(result.status).toBe('normal');
    expect(result.hours).toBe(9);
  });

  it('缺中间两段按整天兜底时同样吃容错', () => {
    expect(judgeAttendanceDay(['07:03', '17:26'], fieldSettings()).hours).toBe(9);
  });
});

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

/** 现场那套时间：上午 07:00–11:30、下午 13:20–18:00。 */
function lateStaySettings(lateStayCounts: boolean): AttendanceRuleSettings {
  return {
    rules: [
      { time: '07:00', late: 20, early: 10 },
      { time: '11:30', late: 0, early: 10 },
      { time: '13:20', late: 20, early: 0 },
      { time: '18:00', late: 0, early: 15 },
    ],
    singlePunchCounts: false,
    missingMiddleCounts: false,
    middleOnlyCounts: false,
    lateStayCounts,
  };
}

describe('加班晚走也算一天', () => {
  const on = lateStaySettings(true);
  const off = lateStaySettings(false);

  it('22:00 才走、没打 18:00 的卡：勾选后按一天计，工时补足并另计加班', () => {
    // 17:12 这条是下午上班卡，落在 13:20 与 18:00 的中点右侧，归到下班的段里，
    // 于是这一天看起来「缺下午上班」—— 这正是库里真实出现的那类记录。
    const result = judgeAttendanceDay(['07:00', '11:30', '17:12', '18:03', '22:00'], on);
    expect(result.status).toBe('normal');
    expect(result.halves).toHaveLength(1);
    expect(result.halves[0]).toMatchObject({ key: 'full', start: '07:00', end: '22:00' });
    expect(result.hours).toBe(9.2);
    expect(result.overtime).toMatchObject({ start: '18:00', end: '22:00', hours: 4 });
  });

  it('不勾选时同一条记录仍是半天，工时只有上午那一段', () => {
    const result = judgeAttendanceDay(['07:00', '11:30', '17:12', '18:03', '22:00'], off);
    expect(result.status).toBe('half');
    expect(result.hours).toBe(4.5);
    // 加班照旧按最后一次打卡算，不因为状态是半天就丢掉
    expect(result.overtime?.hours).toBe(4);
  });

  it('缺上午下班、22:00 才走也按一天计', () => {
    const result = judgeAttendanceDay(['07:00', '13:20', '22:00'], on);
    expect(result.status).toBe('normal');
    expect(result.hours).toBe(9.2);
  });

  it('只晚 20 分钟不算「晚走」，仍按半天', () => {
    expect(judgeAttendanceDay(['07:00', '11:30', '18:20'], on).status).toBe('half');
  });

  it('正好晚 30 分钟就生效', () => {
    expect(judgeAttendanceDay(['07:00', '11:30', '18:30'], on)).toMatchObject({
      status: 'normal',
      hours: 9.2,
    });
  });

  it('没有上午上班卡时不因为晚走而算一天（分不清上没上班）', () => {
    expect(judgeAttendanceDay(['11:30', '13:25', '20:02'], on).status).toBe('missing');
  });

  it('四段齐全、晚走照常一天，开不开这个开关都一样', () => {
    const punched = ['07:00', '11:30', '13:20', '22:00'];
    expect(judgeAttendanceDay(punched, on)).toMatchObject({ status: 'normal', hours: 9.2 });
    expect(judgeAttendanceDay(punched, off)).toMatchObject({ status: 'normal', hours: 9.2 });
    expect(judgeAttendanceDay(punched, off).overtime?.hours).toBe(4);
  });
});

describe('normalizeAttendanceSettings', () => {
  it('离职扣除开关透传给导出用：勾了才是 true，老数据缺省不扣', () => {
    expect(normalizeAttendanceSettings({ deductAmount: true }).deductAmount).toBe(true);
    expect(normalizeAttendanceSettings({ deductAmount: false }).deductAmount).toBe(false);
    // 老版本页面把整份设置塞进 query，但可能还没有这个键 —— 不能因为缺键就变成「扣」。
    expect(normalizeAttendanceSettings({}).deductAmount).toBe(false);
    expect(normalizeAttendanceSettings(null).deductAmount).toBe(false);
  });

  it('JSON 字符串同样解析得出（GET 列表把设置塞在 query 里）', () => {
    expect(parseAttendanceSettings('{"deductAmount":true}').deductAmount).toBe(true);
    expect(parseAttendanceSettings('坏 JSON').deductAmount).toBe(false);
  });
});
