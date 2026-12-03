/**
 * 工资表接口。
 *
 * 列表与导出共用同一套筛选参数（月份 + 判定规则 + 定薪状态），
 * 所以「屏幕上看到的」和「导出的」永远一致。
 */
import { apiFetch } from '../utils/request';
import type { DepartmentItem, SpreadsheetFile } from '../types/permission';
import type { SalaryListQuery, SalaryListResult } from '../types/salary';

export function fetchSalaries(query: SalaryListQuery = {}): Promise<SalaryListResult> {
  return apiFetch<SalaryListResult>('/api/admin/salary/list', { query: { ...query } });
}

/** 导出当前筛选结果：服务端生成 xlsx 并以 base64 回传；带 templateId 时按模板填。 */
export function exportSalaries(
  query: SalaryListQuery & { templateId?: number } = {},
): Promise<SpreadsheetFile> {
  return apiFetch<SpreadsheetFile>('/api/admin/salary/export', { query: { ...query } });
}

/** 项目筛选下拉：走工资自己的节点，项目管理员也能拿到（部门管理接口会 401）。 */
export function fetchSalaryProjects(): Promise<{ list: DepartmentItem[]; total: number }> {
  return apiFetch<{ list: DepartmentItem[]; total: number }>('/api/admin/salary/projects');
}

/** 工资导出模板：服务端只回元信息，原件在导出时按 id 取用。 */
export interface SalaryTemplateItem {
  id: number;
  name: string;
  fileName: string;
  /** 字节数 */
  size: number;
  createTime: number;
  creatorName: string;
}

export function fetchSalaryTemplates(): Promise<{ list: SalaryTemplateItem[] }> {
  return apiFetch<{ list: SalaryTemplateItem[] }>('/api/admin/salary/templates');
}

export function uploadSalaryTemplate(file: File): Promise<SalaryTemplateItem> {
  const form = new FormData();
  form.append('file', file);
  return apiFetch<SalaryTemplateItem>('/api/admin/salary/templates', {
    method: 'POST',
    body: form,
  });
}

export function deleteSalaryTemplate(id: number): Promise<{ id: number }> {
  return apiFetch<{ id: number }>('/api/admin/salary/templates', {
    method: 'DELETE',
    query: { id },
  });
}
