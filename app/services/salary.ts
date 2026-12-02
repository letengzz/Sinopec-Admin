/**
 * 工资表接口。
 *
 * 列表与导出共用同一套筛选参数，所以「屏幕上看到的」和「导出的」永远一致。
 */
import { apiFetch } from '../utils/request';
import type { DepartmentItem, SpreadsheetFile } from '../types/permission';
import type { SalaryListQuery, SalaryListResult } from '../types/salary';

export function fetchSalaries(query: SalaryListQuery = {}): Promise<SalaryListResult> {
  return apiFetch<SalaryListResult>('/api/admin/salary/list', { query: { ...query } });
}

/** 导出当前筛选结果：服务端生成 xlsx 并以 base64 回传。 */
export function exportSalaries(query: SalaryListQuery = {}): Promise<SpreadsheetFile> {
  return apiFetch<SpreadsheetFile>('/api/admin/salary/export', { query: { ...query } });
}

/** 项目筛选下拉：走工资自己的节点，项目管理员也能拿到（部门管理接口会 401）。 */
export function fetchSalaryProjects(): Promise<{ list: DepartmentItem[]; total: number }> {
  return apiFetch<{ list: DepartmentItem[]; total: number }>('/api/admin/salary/projects');
}
