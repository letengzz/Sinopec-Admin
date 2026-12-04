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
  /** 扣除工资（元/月，固定）；列表展示这一列，从考勤最终工资里扣 */
  deductionSalary: number | null;
  /** 当月考勤工时（小时，含加班）：按考勤判定规则实时折算，接口返回但不展示 */
  monthHours: number;
  /** 当月考勤工时（天）= 小时 ÷ 当月标准日工时（上午段 + 下午段），列表展示这一列 */
  monthDays: number;
  /** 当月考勤最终工资 = 考勤工时（天）× 考勤日工资；未定薪 = null */
  finalSalary: number | null;
  /** 当月实际最终工资 = 考勤工时（天）× 实际日工资；没填实际工资 = null */
  actualFinalSalary: number | null;
  /** 差价 =（实际日工资 − 考勤日工资）× 考勤工时（天）；两个日薪缺一个 = null */
  diff: number | null;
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
  /**
   * 当前筛选范围内是否有人填了扣除工资。
   * 列表据此决定要不要显示「扣除工资」列：一个人都没填就整列不出现。
   */
  deductionSalaryInUse: boolean;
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

/** 三种工资项：考勤工资（算最终工资）、实际工资（对照参考）、扣除工资（元/月固定）。 */
export type WageField = 'attendance' | 'actual' | 'deduction';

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
  /** 扣除工资（元/月，固定），未填 = null */
  deductionSalary: number | null;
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

/** 最终差价弹窗里，一个人某个月的未发差价。 */
export interface SalaryDiffMonth {
  /** YYYY-MM */
  month: string;
  /** 那个月的考勤工时（天） */
  days: number;
  /** 那个月的差价（元）；负数 = 实际工资低于考勤工资 */
  diff: number;
}

/** 最终差价弹窗里的一行：一个未发完工资的离职员工。 */
export interface SalaryDiffItem {
  id: number;
  nickname: string;
  departmentName: string;
  /** 离职日期 YYYY-MM-DD */
  resignDate: string;
  /** 未发月份明细，按月份正序 */
  months: SalaryDiffMonth[];
  monthCount: number;
  /** 未发月份的工时合计（天） */
  days: number;
  /** 未发月份的差价合计（元） */
  diff: number;
}

export interface SalaryDiffResult {
  rows: SalaryDiffItem[];
  /** 涉及到的未发月份，倒序 */
  months: string[];
  /** 总差价（元） */
  totalDiff: number;
  /** 未发月份的工时合计（天） */
  totalDays: number;
}
