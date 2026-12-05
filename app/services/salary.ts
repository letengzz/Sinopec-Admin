/**
 * 工资表接口。
 *
 * 列表与导出共用同一套筛选参数（月份 + 判定规则 + 定薪状态），
 * 所以「屏幕上看到的」和「导出的」永远一致。
 */
import { apiFetch } from '../utils/request';
import type { DepartmentItem, SpreadsheetFile } from '../types/permission';
import type {
  SalaryDiffResult,
  SalaryListQuery,
  SalaryListResult,
  SalaryPayoutMonth,
  SalaryWageItem,
  SalaryWageSaveItem,
  WageField,
} from '../types/salary';

export function fetchSalaries(query: SalaryListQuery = {}): Promise<SalaryListResult> {
  return apiFetch<SalaryListResult>('/api/admin/salary/list', { query: { ...query } });
}

/** 导出当前筛选结果：服务端生成 xlsx 并以 base64 回传；带 templateId 时按模板填。 */
export function exportSalaries(
  query: SalaryListQuery & {
    templateId?: number;
    /** 导出每页条数，-1 = 不分段 */
    pageSize?: number;
    summaryEnabled?: boolean;
    summaryFields?: string;
  } = {},
): Promise<SpreadsheetFile> {
  return apiFetch<SpreadsheetFile>('/api/admin/salary/export', { query: { ...query } });
}

/** 项目筛选下拉：走工资自己的节点，项目管理员也能拿到（部门管理接口会 401）。 */
export function fetchSalaryProjects(): Promise<{ list: DepartmentItem[]; total: number }> {
  return apiFetch<{ list: DepartmentItem[]; total: number }>('/api/admin/salary/projects');
}

/** 工资设置弹窗的人员名单：不分页，按岗位批量填时要一次看全同一岗位的人。 */
export function fetchSalaryWages(
  query: SalaryListQuery = {},
): Promise<{ list: SalaryWageItem[]; total: number }> {
  return apiFetch<{ list: SalaryWageItem[]; total: number }>('/api/admin/salary/wages', {
    query: { ...query },
  });
}

/** 批量保存工资：只提交改过的行，另一列不会被清空。 */
export function saveSalaryWages(
  field: WageField,
  items: SalaryWageSaveItem[],
): Promise<{ field: WageField; updated: number }> {
  return apiFetch<{ field: WageField; updated: number }>('/api/admin/salary/wages', {
    method: 'POST',
    body: { field, items },
  });
}

/**
 * 某项目的发放月份列表：最近 12 个月 + 历史上标记过的月份。
 *
 * 发放按项目隔离，所以必须带项目 id —— 切换项目看到的「已发 / 未发」不一样。
 */
export function fetchSalaryPayouts(departmentId: number): Promise<{ list: SalaryPayoutMonth[] }> {
  return apiFetch<{ list: SalaryPayoutMonth[] }>('/api/admin/salary/payout', {
    query: { departmentId },
  });
}

/** 标记 / 撤销某个项目某些月份的发放状态。 */
export function setSalaryPayout(
  departmentId: number,
  months: string[],
  paid: boolean,
): Promise<{ months: string[]; paid: boolean; departmentId: number }> {
  return apiFetch<{ months: string[]; paid: boolean; departmentId: number }>(
    '/api/admin/salary/payout',
    {
      method: 'POST',
      body: { departmentId, months, paid },
    },
  );
}

/**
 * 最终差价：未发薪的离职员工，各未发月份的差价与总计。
 *
 * 与列表同一套筛选（月份 + 规则），所以弹窗里的数字和列表最后一列对得上。
 */
export function fetchSalaryDiffs(query: SalaryListQuery = {}): Promise<SalaryDiffResult> {
  return apiFetch<SalaryDiffResult>('/api/admin/salary/diff', { query: { ...query } });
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
  /** 是否已配置「对应关系」：配过就按配置填，没配按表头文字自动识别 */
  mapped: boolean;
  /** 模板归属项目（顶级部门 id）；0 = 通用模板 */
  departmentId: number;
  /** 归属项目名；通用模板为空串 */
  departmentName: string;
}

/** 「对应关系」里可选的系统字段：顺序与下拉一致。 */
export type SalaryTemplateField =
  | 'serialNumber'
  | 'idCard'
  | 'name'
  | 'mobile'
  | 'bankName'
  | 'bankAccount'
  | 'bankCode'
  | 'position'
  | 'monthDays'
  | 'attendanceSalary'
  | 'deductionSalary'
  | 'finalSalary';

/** 模板表头的一列：左侧显示的列号与文字，右侧当前配的字段。 */
export interface SalaryTemplateMappingColumn {
  column: number;
  label: string;
  field: SalaryTemplateField | null;
  /** 公式列：`{I}` 这类占位符在导出时换成当前行，如 `=ROUND({I}*{J},0)` */
  formula: string | null;
  /** 文本列：每行都填这段文字，`{字段名}` 按人替换，`{你好{5}}` 只填 5 行 */
  text: string | null;
}

export interface SalaryTemplateMappingResult {
  id: number;
  headerRow: number;
  columns: SalaryTemplateMappingColumn[];
  /** false = 还没保存过，field 是按列名猜的建议值 */
  saved: boolean;
}

/**
 * 模板列表：带项目 id 只回该项目的模板 + 通用模板；不带 = 全部项目。
 */
export function fetchSalaryTemplates(departmentId = 0): Promise<{ list: SalaryTemplateItem[] }> {
  return apiFetch<{ list: SalaryTemplateItem[] }>('/api/admin/salary/templates', {
    query: departmentId > 0 ? { departmentId } : {},
  });
}

/** 读模板表头 + 已保存（或建议）的列对应关系。 */
export function fetchSalaryTemplateMapping(id: number): Promise<SalaryTemplateMappingResult> {
  return apiFetch<SalaryTemplateMappingResult>('/api/admin/salary/templates/mapping', {
    query: { id },
  });
}

/**
 * 一列要填的内容：
 *   · 系统字段；
 *   · `{ formula }` —— 以 `=` 开头的 Excel 公式，`{列字母}` / `{字段名}` 按行展开；
 *   · `{ text }` —— 不以 `=` 开头的固定文字，每行都填，`{你好{5}}` 只填 5 行。
 */
export type SalaryTemplateMappingValue =
  | SalaryTemplateField
  | { formula: string }
  | { text: string };

/** 保存整表的列对应关系：key 是列号（1 起）。 */
export function saveSalaryTemplateMapping(
  id: number,
  headerRow: number,
  columns: Record<number, SalaryTemplateMappingValue>,
): Promise<{ id: number; columns: number }> {
  return apiFetch<{ id: number; columns: number }>('/api/admin/salary/templates/mapping', {
    method: 'POST',
    body: { id, headerRow, columns },
  });
}

export function uploadSalaryTemplate(file: File, departmentId: number): Promise<SalaryTemplateItem> {
  const form = new FormData();
  form.append('file', file);
  form.append('departmentId', String(departmentId));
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
