/** 工资表：一行一个账号，金额口径与用户管理里的「考勤工资 / 实际工资」完全一致。 */
export interface SalaryItem {
  id: number;
  nickname: string;
  /** 全部项目名称，顿号拼接；未分配 = 空串 */
  departmentName: string;
  position: string;
  /** 考勤工资（元/日），未定薪 = null（与 0 元区分） */
  attendanceSalary: number | null;
  /** 实际工资（元/日）；列表不展示，工资设置弹窗里维护 */
  actualSalary: number | null;
  /** 当月考勤工时（小时，含加班）：按考勤判定规则实时折算 */
  monthHours: number;
  /** 当月最终工资 = 工时 ÷ 标准日工时 × 考勤日工资；未定薪 = null */
  finalSalary: number | null;
  /** 当月工资是否已发放 */
  paid: boolean;
  /** 离职日期 YYYY-MM-DD；空串 = 在职。列表据此把整行标红 */
  resignDate: string;
  /** enable / disable */
  status: string;
}

export interface SalaryListResult {
  list: SalaryItem[];
  total: number;
  page: number;
  limit: number;
  /**
   * 当前筛选范围内是否有人填了实际工资。
   *
   * 列表据此决定要不要显示「实际工资」列：一个人都没填就整列不出现，
   * 有人填了才插到「考勤工资」右边。由服务端按全量结果算，翻页不会忽隐忽现。
   */
  actualSalaryInUse: boolean;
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
  /** 工资月份 YYYY-MM，默认当月 */
  month?: string;
  /** 考勤判定规则（JSON 字符串）：工时按它折算，和考勤页共用同一份 */
  settings?: string;
}

/** 两种工资：考勤工资（算最终工资）与实际工资（对照参考）。 */
export type WageField = 'attendance' | 'actual';

/** 工资设置弹窗里的一行。 */
export interface SalaryWageItem {
  id: number;
  nickname: string;
  departmentName: string;
  position: string;
  /** 考勤工资（元/日），未填 = null */
  attendanceSalary: number | null;
  /** 实际工资（元/日），未填 = null */
  actualSalary: number | null;
  /** enable / disable */
  status: string;
}

export interface SalaryWageSaveItem {
  userId: number;
  /** 金额（元/日）；null = 清空 */
  amount: number | null;
}

/** 工资发放弹窗里的一行：一个月一条。 */
export interface SalaryPayoutMonth {
  /** YYYY-MM */
  month: string;
  paid: boolean;
  /** 标记发放的时间（秒），未发放 = 0 */
  paidTime: number;
  operatorName: string;
}
