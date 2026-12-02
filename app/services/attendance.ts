/**
 * 考勤数据接口。
 *
 * 导入必须走服务端：账号匹配、写库都在服务端做，前端只负责把文件原样传上去，
 * 再把「导了谁、漏了谁」画出来。
 */
import { apiFetch } from '../utils/request';
import type { DepartmentItem } from '../types/permission';

export interface AttendanceDay {
  /** 考勤日期 YYYY-MM-DD */
  workDate: string;
  /** 当天打卡时刻 HH:mm，按时间升序 */
  punches: string[];
  /** 手动考勤时长（小时）；null = 按打卡自动计算 */
  manualHours: number | null;
  /** 手动加班时长（小时）；null = 按打卡自动计算 */
  manualOvertime: number | null;
}

export interface AttendanceMonthResult {
  userId: number;
  month: string;
  days: AttendanceDay[];
}

/**
 * 离职扣除的输入。
 *
 * `days` 是这个人的**全部**打卡记录：扣除从最后一次考勤往前吃，可能跨月，
 * 只给当前月份的话，最后一天扣不完的那一截就无处可落。
 */
export interface AttendanceDeductionSource {
  userId: number;
  /** 离职日期 YYYY-MM-DD；空串 = 在职 */
  resignDate: string;
  /** 手填的扣除金额（元）；null = 不扣 */
  amount: number | null;
  /** 考勤工资（元/日）：折算工时的分母 */
  dailyWage: number | null;
  /** 实际工资（元/日）：与考勤工资的日差价 × 考勤天数 就是「差价」 */
  actualWage: number | null;
  days: AttendanceDay[];
}

/** 读某人的离职日期、扣除金额、日工资与全部打卡记录。 */
export function fetchAttendanceDeduction(userId: number): Promise<AttendanceDeductionSource> {
  return apiFetch<AttendanceDeductionSource>('/api/admin/attendance/deduction', {
    query: { userId },
  });
}

export interface AttendanceDeductionSaved {
  userId: number;
  resignDate: string;
  amount: number | null;
}

/** 保存离职日期与扣除金额（两个字段一起提交，避免只改一半）。 */
export function saveAttendanceDeduction(payload: {
  userId: number;
  resignDate: string;
  amount: number | null;
}): Promise<AttendanceDeductionSaved> {
  return apiFetch<AttendanceDeductionSaved>('/api/admin/attendance/deduction', {
    method: 'POST',
    body: payload,
  });
}

export interface AttendanceUnmatchedPerson {
  name: string;
  idCard: string;
  rows: number;
}

/** 本次导入与库里旧值的差异：用来判断「文件里到底有没有新值」。 */
export interface AttendanceImportDiff {
  added: number;
  changed: number;
  unchanged: number;
  removed: number;
  samples: Array<{ userId: number; workDate: string; before: string; after: string }>;
}

export interface AttendanceImportResult {
  fileName: string;
  /** 报表里读到的打卡条数（明细表按行、格子表按切分出的时刻） */
  totalRows: number;
  /** 匹配到账号的人数 */
  matchedPeople: number;
  /** 写入的「人 × 天」条数 */
  importedDays: number;
  /** 没匹配到账号的人 */
  unmatched: AttendanceUnmatchedPerson[];
  /** 姓名/身份证号/打卡时间不合法的行数 */
  invalidRows: number;
  /** 本次覆盖到的月份（YYYY-MM，升序），这些月份的旧记录已整体替换 */
  months: string[];
  /** 报表表头的统计区间，老报表没写时为 null */
  range: { from: string; to: string } | null;
  /** 数据来源：`detail` = 原始记录明细；`grid` = 只有「打卡时间」表，逐格切分 */
  source: 'detail' | 'grid';
  /** 与库里旧值的差异 */
  diff: AttendanceImportDiff;
}

/** 某人某月的原始打卡记录（按月）。 */
export function fetchAttendanceMonth(userId: number, month: string): Promise<AttendanceMonthResult> {
  return apiFetch<AttendanceMonthResult>('/api/admin/attendance/month', {
    query: { userId, month },
  });
}

/** 导入钉钉考勤报表（xlsx）。 */
export function importDingTalkAttendance(file: File): Promise<AttendanceImportResult> {
  const form = new FormData();
  form.append('file', file);
  return apiFetch<AttendanceImportResult>('/api/admin/attendance/import', {
    method: 'POST',
    body: form,
  });
}

export interface AttendanceManualResult {
  userId: number;
  workDate: string;
  manualHours: number | null;
  manualOvertime: number | null;
}

/** 手动改某人某天的考勤时长 / 加班时长；传 null 表示回到自动计算。 */
export function saveAttendanceManual(payload: {
  userId: number;
  workDate: string;
  hours: number | null;
  overtime: number | null;
}): Promise<AttendanceManualResult> {
  return apiFetch<AttendanceManualResult>('/api/admin/attendance/day', {
    method: 'POST',
    body: payload,
  });
}

/** 批量改某人若干天的考勤时长 / 加班时长；hours 传 null 表示回到自动计算。 */
export interface AttendanceBatchManualResult {
  userId: number;
  count: number;
  saved: Array<{
    workDate: string;
    manualHours: number | null;
    manualOvertime: number | null;
  }>;
}

export function saveAttendanceManualBatch(payload: {
  userId: number;
  items: Array<{ workDate: string; hours: number | null; overtime: number | null }>;
}): Promise<AttendanceBatchManualResult> {
  return apiFetch<AttendanceBatchManualResult>('/api/admin/attendance/day-batch', {
    method: 'POST',
    body: payload,
  });
}

/** 导出模板：管理员上传的分包考勤表原件。 */
export interface AttendanceTemplateItem {
  id: number;
  name: string;
  fileName: string;
  /** 字节数 */
  size: number;
  createTime: number;
  creatorName: string;
}

export function fetchAttendanceTemplates(): Promise<{ list: AttendanceTemplateItem[] }> {
  return apiFetch<{ list: AttendanceTemplateItem[] }>('/api/admin/attendance/templates');
}

export function uploadAttendanceTemplate(file: File): Promise<AttendanceTemplateItem> {
  const form = new FormData();
  form.append('file', file);
  return apiFetch<AttendanceTemplateItem>('/api/admin/attendance/templates', {
    method: 'POST',
    body: form,
  });
}

export function deleteAttendanceTemplate(id: number): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/attendance/templates', {
    method: 'DELETE',
    query: { id },
  });
}

/** 导出结果：base64 走统一信封，前端用 saveBase64File 落盘。 */
export interface AttendanceExportFile {
  fileName: string;
  mime: string;
  base64: string;
  months: string[];
  peopleByMonth: Array<{ month: string; people: number }>;
}

/**
 * 导出某几个月的考勤表。
 *
 * 传当前设置而不是只传月份：工时/加班是按设置算的，服务端拿到的设置必须是
 * 页面上正在生效的那一份，否则导出的数字和日历对不上。
 */
export function exportAttendance(payload: {
  templateId: number;
  months: string[];
  /** 当前项目；0 = 不限项目，导出全部有考勤记录的人 */
  projectId: number;
  /** 按月的人员顺序：{ '2026-09': [userId...] }；没有的月份按岗位 + 姓名排 */
  userOrders: Record<string, number[]>;
  settings: unknown;
}): Promise<AttendanceExportFile> {
  return apiFetch<AttendanceExportFile>('/api/admin/attendance/export', {
    method: 'POST',
    body: payload,
  });
}

/** 导出名单里的人：调整顺序时列在弹窗里。 */
export interface AttendanceExportPersonOption {
  id: number;
  name: string;
  position: string;
}

export function fetchAttendanceExportPeople(payload: {
  months: string[];
  projectId: number;
}): Promise<{ people: AttendanceExportPersonOption[] }> {
  return apiFetch<{ people: AttendanceExportPersonOption[] }>(
    '/api/admin/attendance/export-people',
    { method: 'POST', body: payload },
  );
}

// --- 项目 / 人员下拉 ---------------------------------------------------------

/**
 * 考勤页的项目下拉（可见范围内）。
 *
 * 不用系统管理那两个接口：项目管理员只有考勤节点，去问 `system/department/index`
 * 会 401，下拉就空了。这两个接口的可见范围同样由服务端按部门推导。
 * 返回结构与部门管理一致，页面上的「顶级项目」推导逻辑不用改。
 */
export function fetchAttendanceProjects(): Promise<{
  list: DepartmentItem[];
  total: number;
}> {
  return apiFetch<{ list: DepartmentItem[]; total: number }>('/api/admin/attendance/projects');
}

/** 人员下拉：可见范围内启用状态的账号，带所属项目（前端按顶级项目归组）。 */
export interface AttendanceMemberOption {
  id: number;
  nickname: string;
  departmentIds: number[];
}

export function fetchAttendanceMembers(): Promise<{
  list: AttendanceMemberOption[];
  total: number;
}> {
  return apiFetch<{ list: AttendanceMemberOption[]; total: number }>(
    '/api/admin/attendance/members',
  );
}
