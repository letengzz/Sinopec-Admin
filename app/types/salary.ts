/** 工资表：一行一个账号，金额口径与用户管理里的「考勤工资 / 实际工资」完全一致。 */
export interface SalaryItem {
  id: number;
  username: string;
  nickname: string;
  /** 全部项目名称，顿号拼接；未分配 = 空串 */
  departmentName: string;
  position: string;
  /** 考勤工资（元），未定薪 = null（与 0 元区分） */
  attendanceSalary: number | null;
  actualSalary: number | null;
  /** enable / disable */
  status: string;
}

export interface SalaryListResult {
  list: SalaryItem[];
  total: number;
  page: number;
  limit: number;
}

/** 定薪状态：空 = 不限，set = 至少填了一个，unset = 两个都没填 */
export type SalaryState = '' | 'set' | 'unset';

export interface SalaryListQuery {
  page?: number;
  limit?: number;
  keyword?: string;
  /** 部门 id（含子部门），0 / 不传 = 不限 */
  departmentId?: number;
  state?: SalaryState;
}
