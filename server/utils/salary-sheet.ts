/**
 * 工资表模板渲染。
 *
 * 与考勤模板同一套路：单位交上来的工资表有自己的版式（合并单元格、签字栏、合计行），
 * 用代码重画一遍永远差一点，所以这里只做一件事 —— **打开管理员上传的原件，
 * 按表头找到该填的列，把数字填进去**，其余一个字节都不动。
 *
 * 表头是靠列名认的（不写死列序），所以列顺序不同、多几列说明列都能直接用：
 *   姓名 / 项目 / 职位 / 考勤工资（日薪）/ 考勤工时（天）/ 考勤最终工资 /
 *   实际工资 / 实际最终工资 / 差价 / 是否发薪
 * 找到「姓名」所在行即为表头行，其下一行开始填人；遇到「合计 / 签字」这类行就停。
 * 模板留的数据行不够时，按最后一行数据行的样式自动往下扩，合计行顺延，
 * 这样导出的表仍然保持单位模板的版式。
 */
import ExcelJS from 'exceljs';
import { ApiError } from './http';

type ExcelLoadInput = Parameters<ExcelJS.Xlsx['load']>[0];

/** 一个人要填进表里的一行。金额与工时已经是算好的数，渲染层不做任何换算。 */
export interface SalarySheetRow {
  name: string;
  project: string;
  position: string;
  /** 考勤工资（元/日），未定薪 = null（留空） */
  attendanceSalary: number | null;
  /** 实际工资（元/日），没填 = null（留空） */
  actualSalary?: number | null;
  /** 扣除工资（元/月，固定），没填 = null（留空） */
  deductionSalary?: number | null;
  /** 当月考勤工时（天）：小时已按当月标准日工时折过，与列表同一列同口径 */
  monthDays: number;
  /** 考勤最终工资（元），未定薪 = null（留空） */
  finalSalary: number | null;
  /** 实际最终工资（元）= 工时（天）× 实际日工资；没填实际工资 = null（留空） */
  actualFinalSalary?: number | null;
  /** 差价（元）=（实际日薪 − 考勤日薪）× 工时（天）；缺一个日薪 = null（留空） */
  diff?: number | null;
  /** 是否发薪；未来用不到时留 undefined，对应列就不填 */
  paid?: boolean;
  /** 以下字段只在「对应关系」里勾了才去查：都涉密，平时不进列表 */
  idCard?: string;
  mobile?: string;
  bankName?: string;
  bankAccount?: string;
  bankCode?: string;
}

/**
 * 「对应关系」里可选的系统字段。
 *
 * 顺序就是下拉里的顺序（自增编号 → 身份证号 → 姓名 → 手机号 → 开户行 → 账号 →
 * 行号 → 职位 → 考勤工日 → 考勤工资 → 扣除工资 → 考勤最终工资）：
 * 模板里最左边通常是序号，身份信息居中，靠右才放工资。
 */
export const SALARY_TEMPLATE_FIELDS = [
  'serialNumber',
  'idCard',
  'name',
  'mobile',
  'bankName',
  'bankAccount',
  'bankCode',
  'position',
  'monthDays',
  'attendanceSalary',
  'deductionSalary',
  'finalSalary',
] as const;

export type SalaryTemplateField = (typeof SALARY_TEMPLATE_FIELDS)[number];

/** 模板表头的一列：列号（1 起）+ 表头文字。 */
export interface TemplateColumn {
  column: number;
  label: string;
}

export interface TemplateHeader {
  /** 表头在第几行 */
  headerRow: number;
  columns: TemplateColumn[];
}

/**
 * 一列填什么：系统字段、一条 Excel 公式，或者一段固定文本。
 *
 * 公式（管理员写的是以 `=` 开头，存库时去掉等号）里的 `{I}` 表示「本行的 I 列」，
 * 导出时按数据实际所在行换成 `I30`、`I40`，所以 `=ROUND({I}*{J},0)` 填到第 30 行
 * 就是 `=ROUND(I30*J30,0)`。
 *
 * 文本（不以 `=` 开头）按文字写进格子：每行都填这段文字，`{字段名}` 换成该行的人名、
 * 天数等；想只填前几行写 `{你好{5}}`，就只填 5 行。
 */
export type TemplateColumnValue =
  | SalaryTemplateField
  | { formula: string }
  | { text: string };

/** 人工配置的列对应关系：列号 → 系统字段 / 公式（没配的列导出时保持原样）。 */
export interface TemplateColumnMapping {
  headerRow: number;
  columns: Partial<Record<number, TemplateColumnValue>>;
}

/**
 * 公式里认得的字段名。
 *
 * 第一个是下拉里的正式叫法，后面几个是模板/工资员常用的别名；
 * 最后带上英文界面里的叫法，中文环境用不到，英文环境照着填也能用。
 * 英文 key 也认（`{deductionSalary}`），大小写不敏感。
 */
export const TEMPLATE_FIELD_NAMES: Record<SalaryTemplateField, readonly string[]> = {
  serialNumber: ['自增编号', '序号', 'Auto number'],
  idCard: ['身份证号码', '身份证', 'ID number'],
  name: ['姓名', '名字', 'Name'],
  mobile: ['手机号', '手机号码', '电话', 'Mobile'],
  bankName: ['开户行名称', '开户银行', '开户行', 'Bank name'],
  bankAccount: ['工资银行账号', '银行账号', '银行卡号', '账号', 'Salary account'],
  bankCode: ['银行行号', '联行号', 'Bank code'],
  position: ['职位', '岗位', 'Position'],
  monthDays: ['考勤工日', '出勤天数', '天数', 'Attendance days'],
  attendanceSalary: ['考勤工资', '日工资', 'Attendance salary'],
  deductionSalary: ['扣除工资', '扣除', 'Deduction', 'Deduction (per month)'],
  finalSalary: ['考勤最终工资', '最终工资', '实发工资', 'Attendance final pay'],
};

const TEMPLATE_FIELD_ALIASES: Readonly<Record<string, SalaryTemplateField>> = (() => {
  const map: Record<string, SalaryTemplateField> = {};
  for (const field of SALARY_TEMPLATE_FIELDS) {
    map[field] = field;
    map[field.toLowerCase()] = field;
    for (const name of TEMPLATE_FIELD_NAMES[field]) map[name] = field;
  }
  return map;
})();

/**
 * 去掉名字末尾的单位说明：`扣除工资（元/月）` → `扣除工资`、`Deduction (per month)` → `Deduction`。
 *
 * 表头与下拉里常带单位，照着自己抄成 `{扣除工资（元/月）}` 是人之常情，
 * 不该因为多了四个字就说「无法识别」。
 */
function stripUnitSuffix(text: string): string {
  return text.replace(/\s*[（(][^（）()]*[）)]\s*$/u, '').trim();
}

/** 花括号里的词是不是某个系统字段：先按名字对，再容忍末尾的单位说明。 */
function lookupFieldAlias(raw: string): SalaryTemplateField | null {
  const text = raw.trim();
  if (!text) return null;
  const direct = TEMPLATE_FIELD_ALIASES[text] ?? TEMPLATE_FIELD_ALIASES[text.toLowerCase()];
  if (direct) return direct;
  const stripped = stripUnitSuffix(text);
  if (!stripped || stripped === text) return null;
  return TEMPLATE_FIELD_ALIASES[stripped] ?? TEMPLATE_FIELD_ALIASES[stripped.toLowerCase()] ?? null;
}

const MAX_TEMPLATE_FORMULA_LENGTH = 500;

/** 公式编译需要的上下文：当前行号 + 字段在哪一列（或这一行的值）。 */
export interface TemplateFormulaContext {
  rowNumber: number;
  /** 字段 → 列字母（A、AB…）；返回 null 表示对应关系里没给该字段配列 */
  resolveField: (field: SalaryTemplateField) => string | null;
  /**
   * 字段没配列时，取这一行这个字段的值，编译成公式里的字面量。
   * 不传就沿用老口径：没配列算错，直接报错。
   */
  resolveFieldValue?: (field: SalaryTemplateField) => string | number | null;
}

/** 花括号是否成对：`{if(...){...}}` 会嵌套两层，不能只数个数。 */
function hasBalancedBraces(text: string): boolean {
  let depth = 0;
  for (const char of text) {
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * 归一一条公式：去掉开头的 `=`（exceljs 存公式不带等号），
 * 花括号必须成对，否则写进文件后 Excel 只会弹一个「公式无效」。
 */
export function normalizeTemplateFormula(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  if (text.startsWith('=')) text = text.slice(1).trim();
  if (!text || text.length > MAX_TEMPLATE_FORMULA_LENGTH) return null;
  if (/[\r\n]/u.test(text)) return null;
  if (!hasBalancedBraces(text)) return null;
  return text;
}

/** 从 `start`（指向 `{`）开始找配对的 `}`，找不到返回 -1。 */
function findClosingBrace(text: string, start: number): number {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** 从 `start`（指向 `(`）开始找配对的 `)`，找不到返回 -1。 */
function findClosingParen(text: string, start: number): number {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** 条件里的比较运算符；`!=` 会改写成 Excel 的 `<>`。 */
function findConditionOperator(text: string): { index: number; operator: string } | null {
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    if (depth !== 0) continue;
    for (const operator of ['>=', '<=', '<>', '!=', '>', '<', '=']) {
      if (text.startsWith(operator, index)) return { index, operator };
    }
  }
  return null;
}

/**
 * 把字段值写成公式里的字面量：数字原样（负数加括号，免得 `-{扣除工资}` 里扣款是负数时
 * 拼出 `--200`），文字加双引号，空值算 0。
 */
function toFormulaLiteral(value: string | number | null): string {
  if (value === null || value === '') return '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '0';
    return value < 0 ? `(${value})` : String(value);
  }
  return `"${value.replace(/"/gu, '""')}"`;
}

/**
 * 把 `{列字母}`、`{字段名}` 这类占位换成同行的单元格引用。
 *
 * 公式和 if 条件共用：`{I}` → `I30`，`{扣除工资}` → 该字段所在列的 `K30`。
 */
function resolveFormulaReference(token: string, context: TemplateFormulaContext): string {
  const text = token.trim();
  if (!text) throw new ApiError('公式里有空的占位 {}，请写列字母或字段名');

  if (/^[A-Za-z]{1,3}$/u.test(text)) return `${text.toUpperCase()}${context.rowNumber}`;
  if (/^-?\d+(?:\.\d+)?$/u.test(text)) return text;
  if (/^".*"$/u.test(text)) return text;

  const field = lookupFieldAlias(text);
  if (!field) {
    throw new ApiError(`公式里的「${text}」无法识别：请写 {列字母}、{字段名} 或数字`);
  }
  const column = context.resolveField(field);
  if (column) return `${column}${context.rowNumber}`;
  // 这一列没配：不用为了写一条公式专门占一列，直接把这个人的数值代进去。
  // `{if(扣除工资>0){-{扣除工资}}}` 第 2 行扣 200，就是 `IF(200>0,-200,0)`。
  if (context.resolveFieldValue) return toFormulaLiteral(context.resolveFieldValue(field));
  throw new ApiError(`公式引用了「${text}」，但对应关系里还没给这个字段选一列`);
}

/** 判断条件的一侧：可以是 {占位}，也可以是裸字段名 / 数字 / 列字母。 */
function resolveFormulaOperand(raw: string, context: TemplateFormulaContext): string {
  const text = raw.trim();
  if (!text) throw new ApiError('公式的 if 判断条件缺少一边，例如 {if(扣除工资>0){...}}');
  if (text.startsWith('{') && findClosingBrace(text, 0) === text.length - 1) {
    return compileFormulaBrace(text.slice(1, -1), context);
  }
  return resolveFormulaReference(text, context);
}

/**
 * 条件判断的一侧在这一行的值：字段名、数字、字符串都能算出来；
 * 返回 `undefined` 表示算不出（`{I}` 这种单元格引用，导出时还不知道格子里是多少）。
 */
function resolveOperandValue(
  raw: string,
  context: TemplateFormulaContext,
): number | string | null | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  if (text.startsWith('{') && findClosingBrace(text, 0) === text.length - 1) {
    const inner = text.slice(1, -1).trim();
    // 条件里再套一层 if 太绕，交给 Excel 自己算。
    if (!inner || isConditionalFormula(inner)) return undefined;
    return resolveReferenceValue(inner, context);
  }
  return resolveReferenceValue(text, context);
}

/** 去掉花括号之后的取值：列字母算不出，数字/字符串按字面，字段名去这一行找值。 */
function resolveReferenceValue(
  token: string,
  context: TemplateFormulaContext,
): number | string | null | undefined {
  const text = token.trim();
  if (/^[A-Za-z]{1,3}$/u.test(text)) return undefined;
  if (/^-?\d+(?:\.\d+)?$/u.test(text)) return Number(text);
  if (/^".*"$/u.test(text)) return text.slice(1, -1).replace(/""/gu, '"');
  const field = lookupFieldAlias(text);
  if (!field || !context.resolveFieldValue) return undefined;
  const value = context.resolveFieldValue(field);
  // 没填的按 0 算，和字面量写法保持一致。
  return value === null || value === '' ? 0 : value;
}

function toNumberLike(value: number | string | null): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null) return 0;
  const text = value.trim();
  return /^-?\d+(?:\.\d+)?$/u.test(text) ? Number(text) : null;
}

/** 两边都能当数字就按数字比，否则按文字比；`>` 遇上文字比不出来，返回 null 退回 IF。 */
function compareValues(
  left: number | string | null,
  operator: string,
  right: number | string | null,
): boolean | null {
  const leftNumber = toNumberLike(left);
  const rightNumber = toNumberLike(right);
  if (leftNumber !== null && rightNumber !== null) {
    switch (operator) {
      case '>':
        return leftNumber > rightNumber;
      case '<':
        return leftNumber < rightNumber;
      case '>=':
        return leftNumber >= rightNumber;
      case '<=':
        return leftNumber <= rightNumber;
      case '=':
        return leftNumber === rightNumber;
      case '<>':
      case '!=':
        return leftNumber !== rightNumber;
      default:
        return null;
    }
  }
  const leftText = left === null ? '' : String(left);
  const rightText = right === null ? '' : String(right);
  if (operator === '=') return leftText === rightText;
  if (operator === '<>' || operator === '!=') return leftText !== rightText;
  return null;
}

/** 条件这一行成不成立；`null` = 算不出来（引用的是单元格或文字比大小）。 */
function evaluateIfCondition(condition: string, context: TemplateFormulaContext): boolean | null {
  const operator = findConditionOperator(condition);
  if (!operator) {
    const value = resolveOperandValue(condition, context);
    if (value === undefined) return null;
    if (typeof value === 'number') return value !== 0;
    return (value ?? '').trim() !== '';
  }
  const left = resolveOperandValue(condition.slice(0, operator.index), context);
  const right = resolveOperandValue(condition.slice(operator.index + operator.operator.length), context);
  if (left === undefined || right === undefined) return null;
  return compareValues(left, operator.operator, right);
}

/** 编译 `if(条件){真分支}else{假分支}`；else 省略时假分支为 0。 */
function compileFormulaIf(text: string, context: TemplateFormulaContext): string {
  const open = text.indexOf('(');
  const close = findClosingParen(text, open);
  if (open < 0 || close < 0) throw new ApiError('公式里的 if( 少了右括号');

  const condition = text.slice(open + 1, close).trim();
  if (!condition) throw new ApiError('公式里的 if 判断条件是空的');

  let rest = text.slice(close + 1).trim();
  if (!rest.startsWith('{')) throw new ApiError('公式里的 if 后面要跟 {真分支}');
  const trueEnd = findClosingBrace(rest, 0);
  if (trueEnd < 0) throw new ApiError('公式里的 if 真分支没有闭合');
  const trueBranch = compileFormulaSegment(rest.slice(1, trueEnd), context);
  rest = rest.slice(trueEnd + 1).trim();

  let falseBranch = '0';
  if (rest) {
    const elseMatch = /^else\s*/iu.exec(rest);
    if (!elseMatch) throw new ApiError('公式里的 if 只能写成 {真分支} 或 {真分支}else{假分支}');
    rest = rest.slice(elseMatch[0].length).trim();
    if (!rest.startsWith('{')) throw new ApiError('公式里的 else 后面要跟 {假分支}');
    const falseEnd = findClosingBrace(rest, 0);
    if (falseEnd < 0) throw new ApiError('公式里的 else 分支没有闭合');
    falseBranch = compileFormulaSegment(rest.slice(1, falseEnd), context);
  }

  // 条件和人有关，导出时就知道这一行成不成立：成立只写真分支，不成立只写假分支，
  // Excel 里看不到 IF。两个分支都编译过，写错的那一边照样会报错。
  const outcome = evaluateIfCondition(condition, context);
  if (outcome !== null) return outcome ? trueBranch : falseBranch;

  // 算不出来（比如条件是 {I}>0，格子里是多少要到 Excel 打开才知道）时退回 IF。
  const operator = findConditionOperator(condition);
  const conditionText = operator
    ? `${resolveFormulaOperand(condition.slice(0, operator.index), context)}${
        operator.operator === '!=' ? '<>' : operator.operator
      }${resolveFormulaOperand(condition.slice(operator.index + operator.operator.length), context)}`
    : resolveFormulaOperand(condition, context);

  return `IF(${conditionText},${trueBranch},${falseBranch})`;
}

function isConditionalFormula(inner: string): boolean {
  return /^if\s*\(/iu.test(inner.trim());
}

function compileFormulaBrace(inner: string, context: TemplateFormulaContext): string {
  const text = inner.trim();
  if (!text) throw new ApiError('公式里有空的占位 {}，请写列字母或字段名');
  if (isConditionalFormula(text)) return compileFormulaIf(text, context);
  return resolveFormulaReference(text, context);
}

/** 条件片段直接接在表达式后面时补一个 `+`：`ROUND(...){if(...){-{扣除工资}}}`。 */
function needsJoinOperator(output: string): boolean {
  const trimmed = output.trimEnd();
  if (!trimmed) return false;
  return !/[+\-*/^&<>(=,:]$/u.test(trimmed);
}

function compileFormulaSegment(text: string, context: TemplateFormulaContext): string {
  let output = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char !== '{') {
      output += char;
      index += 1;
      continue;
    }
    const end = findClosingBrace(text, index);
    if (end < 0) throw new ApiError('公式里的花括号没有闭合');
    const inner = text.slice(index + 1, end);
    const compiled = compileFormulaBrace(inner, context);
    index = end + 1;
    // if 的条件不成立、结果就是 0 时整段不写：`ROUND(...)+0` 没意义。
    if (!compiled || (compiled === '0' && output.trim())) continue;
    // 条件片段已经在服务端判好，结果自带正负号（`-200`、`+50`）时直接接上去。
    if (isConditionalFormula(inner) && needsJoinOperator(output) && !/^[+-]/u.test(compiled)) {
      output += '+';
    }
    output += compiled;
  }
  return output;
}

/**
 * 把模板公式编译成这一行的 Excel 公式（不带等号）。
 *
 * 支持三种写法，可混用：
 *   · `{I}`           → 同行 I 列，如 `I30`
 *   · `{扣除工资}`     → 该字段配的那一列，如 `K30`
 *   · `{if(扣除工资>0){-{扣除工资}}}` → 导出时按这一行判好，只写成立的那一边：
 *                        扣了 200 就是 `-K30`（没配列时是 `-200`），条件不成立整段不写。
 *                        只有条件算不出来（引用 `{I}` 这种单元格）才退回 `IF(K30>0,-K30,0)`。
 */
export function compileTemplateFormula(formula: string, context: TemplateFormulaContext): string {
  return compileFormulaSegment(formula, context);
}

/** 文本列：写死的文字 + 只填前几行（null = 每一行都填）。 */
export interface TemplateTextSpec {
  /** 去掉行数控制之后的正文；`{字段名}` 原样留着，导出时按人替换。 */
  text: string;
  rowLimit: number | null;
}

/** 一个 `{5}` 这种纯数字的占位，只用来控制填几行，不写进格子。 */
function isRowLimitToken(inner: string): boolean {
  return /^\d{1,3}$/u.test(inner.trim());
}

function findFieldToken(inner: string): SalaryTemplateField | null {
  return lookupFieldAlias(inner);
}

/**
 * `{你好{5}}` 最外面这一对花括号是人写给人看的，剥掉再当正文；
 * `{姓名}` 这种字段占位要留着，剥了就成了四个字「姓名」。
 *
 * 只有里面还套着一层花括号时才剥：`{不认识}` 得当成写错的字段名报错，
 * 不能悄悄变成四个字「不认识」。
 */
function unwrapTextWrapper(raw: string): string {
  let source = raw;
  for (let guard = 0; guard < 3; guard += 1) {
    if (!source.startsWith('{') || findClosingBrace(source, 0) !== source.length - 1) break;
    const inner = source.slice(1, -1).trim();
    if (!inner || !inner.includes('{')) break;
    if (isRowLimitToken(inner) || findFieldToken(inner)) break;
    source = inner;
  }
  return source;
}

/**
 * 解析文本列：`你好` → 每行都填「你好」；`{你好{5}}` → 只填 5 行；
 * `{姓名}的工资` → 按人填「张三的工资」。
 *
 * 写法不合法（花括号不配对、占位不是系统字段、正文为空）返回 null，
 * 保存接口据此报错、导出时据此跳过该列，绝不再把 `{xxx}` 原样写进工资表。
 */
export function parseTemplateText(raw: unknown): TemplateTextSpec | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TEMPLATE_FORMULA_LENGTH) return null;
  if (/[\r\n]/u.test(trimmed)) return null;
  if (!hasBalancedBraces(trimmed)) return null;

  const source = unwrapTextWrapper(trimmed);
  let text = '';
  let rowLimit: number | null = null;
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char !== '{') {
      text += char;
      index += 1;
      continue;
    }
    const end = findClosingBrace(source, index);
    if (end < 0) return null;
    const inner = source.slice(index + 1, end);
    if (isRowLimitToken(inner)) {
      const limit = Number(inner.trim());
      if (!Number.isInteger(limit) || limit <= 0) return null;
      rowLimit = limit;
      index = end + 1;
      continue;
    }
    if (!findFieldToken(inner)) return null;
    text += `{${inner.trim()}}`;
    index = end + 1;
  }
  if (!text.trim()) return null;
  return { text, rowLimit };
}

/** 存库用：把行数控制拼回正文，读回来再解析一次就还原成同一份 spec。 */
function serializeTemplateText(spec: TemplateTextSpec): string {
  return spec.rowLimit === null ? spec.text : `${spec.text}{${spec.rowLimit}}`;
}

/** 文本列填在这一行的内容：`{字段名}` 换成该字段的值，其余原样。 */
export function compileTemplateText(
  spec: TemplateTextSpec,
  item: SalarySheetRow,
  index: number,
): string {
  const source = spec.text;
  let output = '';
  let cursor = 0;
  while (cursor < source.length) {
    const char = source[cursor]!;
    if (char !== '{') {
      output += char;
      cursor += 1;
      continue;
    }
    const end = findClosingBrace(source, cursor);
    if (end < 0) {
      output += source.slice(cursor);
      break;
    }
    const field = findFieldToken(source.slice(cursor + 1, end));
    if (!field) {
      output += source.slice(cursor, end + 1);
      cursor = end + 1;
      continue;
    }
    const value = mappedValue(item, field, index);
    output += value === null || value === undefined ? '' : String(value);
    cursor = end + 1;
  }
  return output;
}


/**
 * 导出分页选项（模板路径）。与系统格式同一套规则：
 * 勾了小计就每段后插一行小计，否则设置打印分页符。
 */
export interface SalarySheetPaging {
  pageSize: number;
  summaryEnabled: boolean;
  /** 参与小计的字段（必须是 template 字段的子集） */
  summaryFields?: readonly string[];
}

/** 渲染后数据落在哪几行、每列对应什么字段 —— 插小计行要用。 */
interface RenderedLayout {
  dataStartRow: number;
  /** 表头首行：找「考勤最终工资」列要用（表头可能占两行）。 */
  headerRow: number;
  /** 「扣除工资」在哪一列；没配对应关系、表头也没认出来时为空。 */
  deductionColumn?: number;
  /** 管理员自己写了公式 / 文本的列：这些列不自动补扣除工资。 */
  customColumns?: number[];
  /** 列号 → 可求和的系统字段（monthDays / 工资类） */
  sumColumns: Array<{ column: number; field: keyof SalarySheetRow }>;
}

interface ColumnRoles {
  name: number;
  project?: number;
  position?: number;
  dailyWage?: number;
  deduction?: number;
  days?: number;
  finalSalary?: number;
  actualWage?: number;
  actualFinal?: number;
  diff?: number;
  paid?: number;
}

function text(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return '';
  if (typeof value === 'object') {
    const rich = value as ExcelJS.CellRichTextValue;
    if (Array.isArray(rich.richText)) return rich.richText.map((part) => part.text).join('');
    const formula = value as ExcelJS.CellFormulaValue;
    if ('formula' in formula || 'sharedFormula' in formula) {
      return typeof formula.result === 'string' ? formula.result : '';
    }
    const link = value as ExcelJS.CellHyperlinkValue;
    if ('text' in link) return String(link.text ?? '');
  }
  return '';
}

/** 去掉空白再比对表头：模板里「姓 名」「考 勤 工 资」都可能带空格或换行。 */
function label(cell: ExcelJS.Cell): string {
  return text(cell).replace(/\s+/g, '');
}

/**
 * 表头行长什么样的线索：出现两处以上就认为是表头。
 *
 * 不用「姓名 + 工资」这种硬条件，是因为人工配对应关系的模板可能只填
 * 身份证号、银行卡号，根本没有「工资」二字。
 */
const HEADER_HINTS =
  /(序号|编号|姓名|名字|身份证|手机|电话|开户|银行|账号|账户|卡号|行号|职位|岗位|工种|工日|工时|工资|项目|部门|出勤|天数|备注)/u;

function loadWorkbook(template: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  // exceljs 自带的 @types/node 与项目的 Buffer 泛型定义不是同一份，按它的签名对齐。
  return workbook.xlsx.load(template as unknown as ExcelLoadInput).then(() => workbook);
}

function firstWorksheet(workbook: ExcelJS.Workbook): ExcelJS.Worksheet {
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new ApiError('模板里没有工作表');
  return worksheet;
}

/**
 * 找表头行：优先认「首个独立的『序号』单元格」所在的行。
 *
 * 工资模板的第一列几乎都是序号，比按关键词数量打分可靠：大标题或说明行里
 * 也可能出现「姓名 / 工资 / 项目」好几个词，抢走表头后左侧列就全错了。
 * 模板没写序号时才退回打分逻辑（至少命中两处关键词）。
 */
function detectHeaderRow(worksheet: ExcelJS.Worksheet): number {
  const scanRows = Math.min(worksheet.rowCount, 30);
  for (let rowNumber = 1; rowNumber <= scanRows; rowNumber += 1) {
    let hasSerial = false;
    worksheet.getRow(rowNumber).eachCell({ includeEmpty: false }, (cell) => {
      if (label(cell) === '序号') hasSerial = true;
    });
    if (hasSerial) return rowNumber;
  }

  let best = { row: 0, hits: 0 };
  for (let rowNumber = 1; rowNumber <= scanRows; rowNumber += 1) {
    let hits = 0;
    worksheet.getRow(rowNumber).eachCell({ includeEmpty: false }, (cell) => {
      if (HEADER_HINTS.test(label(cell))) hits += 1;
    });
    if (hits > best.hits) best = { row: rowNumber, hits };
  }
  // 只命中一处说明是一条说明文字，不是表头（至少得有「姓名 + 一列」）。
  return best.hits >= 2 ? best.row : 0;
}

/**
 * 表头实际占用的行数。
 *
 * 工资模板里「序号」常占两行：要么那格是上下合并的（A2:A3），
 * 要么上下两行各写了一个独立的「序号」（第一行是分类栏、第二行才是列名）。
 * 只从 headerRow + 1 开始填数，就会把第一个人写进第二行的序号表头里。
 */
function headerSpanRows(worksheet: ExcelJS.Worksheet, headerRow: number): number {
  let lastRow = headerRow;

  // 表头行里向下合并的单元格：合并到哪一行，表头就占到哪一行。
  for (const range of worksheet.model.merges as unknown as string[]) {
    const [from, to] = range.split(':');
    if (!from || !to) continue;
    const start = worksheet.getCell(from);
    const end = worksheet.getCell(to);
    if (Number(start.row) === headerRow && Number(end.row) > lastRow) {
      lastRow = Number(end.row);
    }
  }

  // 紧跟着的几行里还写着独立「序号」的，也算表头（最多看三行，避免误吞数据行）。
  const scanTo = Math.min(worksheet.rowCount, headerRow + 3);
  for (let rowNumber = headerRow + 1; rowNumber <= scanTo; rowNumber += 1) {
    let hasSerial = false;
    worksheet.getRow(rowNumber).eachCell({ includeEmpty: false }, (cell) => {
      if (label(cell) === '序号') hasSerial = true;
    });
    if (!hasSerial) break;
    lastRow = rowNumber;
  }

  return lastRow - headerRow + 1;
}

/** 读出模板表头：行号 + 每列的文字，供「对应关系」弹窗左侧列表用。 */
export async function extractTemplateHeader(template: Buffer): Promise<TemplateHeader> {
  const worksheet = firstWorksheet(await loadWorkbook(template));
  const headerRow = detectHeaderRow(worksheet);
  if (headerRow === 0) {
    throw new ApiError(
      '模板里没找到表头行：请确认第一行附近有「序号 / 姓名 / 身份证号 / 考勤工资」这类列名',
    );
  }

  const columns: TemplateColumn[] = [];
  worksheet.getRow(headerRow).eachCell({ includeEmpty: false }, (cell, column) => {
    const text = label(cell);
    if (text) columns.push({ column, label: text });
  });
  return { headerRow, columns };
}

/**
 * 表头文字 → 建议的系统字段：弹窗打开时先按它预选，人工改一遍比从空开始快。
 *
 * 只做「看了名字就知道」的判断，猜不准的一律返回 null（下拉显示「不填写」），
 * 免得把「账号」这种含糊列名猜成银行卡号，导出一列错数据。
 */
export function suggestTemplateField(raw: string): SalaryTemplateField | null {
  const value = raw.replace(/\s+/g, '');
  if (!value) return null;
  if (value === '序号' || value.includes('自增编号') || value.includes('自动编号')) {
    return 'serialNumber';
  }
  if (value.includes('身份证')) return 'idCard';
  if (value.includes('手机') || value.includes('电话') || value.includes('联系方式')) return 'mobile';
  if (value.includes('开户')) return 'bankName';
  if (value.includes('行号') || value.includes('联行号')) return 'bankCode';
  if (value.includes('卡号') || value.includes('账号') || value.includes('账户')) return 'bankAccount';
  if (value.includes('姓名') || value === '名字') return 'name';
  if (value.includes('职位') || value.includes('岗位') || value.includes('工种')) return 'position';
  if (value.includes('工日') || value.includes('出勤天数') || value.includes('天数')) return 'monthDays';
  // 「扣除工资」要先于笼统的「工资」判断，否则会被 suggest 漏掉。
  if (value.includes('扣除工资') || value.includes('扣款')) return 'deductionSalary';
  if (value.includes('考勤工资') || value.includes('日工资') || value.includes('日薪')) {
    return 'attendanceSalary';
  }
  // 实际工资 / 实际最终工资不在对应关系白名单里，别猜成考勤最终工资。
  if (value.includes('实际')) return null;
  if (value.includes('最终工资') || value.includes('实发') || value.includes('应发')) {
    return 'finalSalary';
  }
  return null;
}

/**
 * 表头文字 → 这一列该填什么。
 *
 * 顺序有讲究：「考勤工资」必须先于笼统的「工资」判断，否则会被当成最终工资；
 * 「工时」也要排除掉「工资」二字，避免「工资工时」这种写法的误判。
 */
function matchRole(raw: string): keyof ColumnRoles | null {
  if (!raw) return null;
  if (raw.includes('姓名') || raw === '名字') return 'name';
  if (raw.includes('项目') || raw.includes('部门')) return 'project';
  if (raw.includes('职位') || raw.includes('岗位') || raw.includes('工种')) return 'position';
  if (raw.includes('发薪') || raw.includes('发放')) return 'paid';
  // 「实际」相关必须排在笼统的「工资」前面，否则「实际最终工资」会被当成最终工资。
  if (raw.includes('差价') || raw.includes('差额')) return 'diff';
  if (raw.includes('实际') && raw.includes('最终')) return 'actualFinal';
  if (raw.includes('实际') && raw.includes('工资')) return 'actualWage';
  if (raw.includes('工时')) return 'days';
  // 「扣除工资」要先于「考勤工资」与笼统的「工资」，否则会被填成日薪或最终工资。
  if (raw.includes('扣除') || raw.includes('扣款')) return 'deduction';
  if (raw.includes('考勤工资') || raw.includes('日工资') || raw.includes('日薪')) return 'dailyWage';
  if (raw.includes('实发') || raw.includes('应发') || raw.includes('最终工资')) return 'finalSalary';
  // 只写「工资」的列按最终工资处理：这是工资表，合计的自然是实发数。
  if (raw.includes('工资')) return 'finalSalary';
  return null;
}

function findHeader(worksheet: ExcelJS.Worksheet): { row: number; columns: ColumnRoles } {
  const scanRows = Math.min(worksheet.rowCount, 30);
  for (let rowNumber = 1; rowNumber <= scanRows; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const columns: Partial<ColumnRoles> = {};
    row.eachCell({ includeEmpty: false }, (cell, columnNumber) => {
      const role = matchRole(label(cell));
      // 同名表头只认第一列：合并单元格里的重复文字不该覆盖真正的数据列。
      if (role && columns[role] === undefined) columns[role] = columnNumber;
    });
    // 有姓名 + 任意一列能填的数就算表头行：模板只写「姓名 + 实际最终工资」也该能用。
    const hasValue =
      columns.days ??
      columns.finalSalary ??
      columns.dailyWage ??
      columns.actualFinal ??
      columns.actualWage ??
      columns.diff;
    if (columns.name && hasValue !== undefined) {
      return { row: rowNumber, columns: columns as ColumnRoles };
    }
  }
  throw new ApiError(
    '模板里没找到「姓名 + 工资/工时」表头行，请确认表头写的是「姓名」「考勤工资」「考勤工时」「考勤最终工资」这类列名',
  );
}

/** 合计行、签字栏：填到这里就该停，不能再往下写人名。 */
const SUMMARY_PATTERN = /^(合计|小计|总计|负责人|签字|制表|审核|批准|备注)/u;

/** 单元格里的公式文本（exceljs 存的是不带等号的 `ROUND(I9*J9,0)`）。 */
function formulaOf(cell: ExcelJS.Cell): string | null {
  const value = cell.value;
  if (!value || typeof value !== 'object' || !('formula' in value)) return null;
  const formula = (value as { formula?: unknown }).formula;
  return typeof formula === 'string' ? formula : null;
}

/** 列号 → Excel 列字母（1 → A，27 → AA），拼接「-F2」这类引用要用。 */
/** 列号 → Excel 列字母：1 → A，27 → AA。公式里引用字段列要用。 */
export function columnLetter(column: number): string {
  let name = '';
  let value = column;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

/**
 * 是不是「考勤最终工资 / 实发工资」这类列。
 *
 * 这类列在单位模板里常写成公式（日工资 × 天数），系统算的是再扣掉「扣除工资」的数；
 * 「实际最终工资」「差价」是另一套口径，不能减扣除，排除掉。
 */
function isFinalWageHeader(raw: string): boolean {
  if (!raw) return false;
  if (raw.includes('实际') || raw.includes('差价') || raw.includes('差额')) return false;
  return raw.includes('最终工资') || raw.includes('实发') || raw.includes('应发');
}

/**
 * 按行号改写公式里的单元格引用。
 *
 * `includeAbsolute=false` 用于「往下复制」：只动相对行（`I9` → `I10`），`$I$9` 保持不动。
 * `includeAbsolute=true` 用于「在中间插行」：插入点之后的绝对行也要顺延，和 Excel 行为一致。
 * 函数名（`LOG10(`）、带 sheet 名的引用（`Sheet1!A1`）不算单元格引用，原样保留。
 */
function rewriteFormulaRows(
  formula: string,
  shift: (row: number) => number,
  includeAbsolute = false,
): string {
  return formula.replace(
    /(\$?)([A-Za-z]{1,3})(\$?)(\d+)/g,
    (match, columnAbs: string, letters: string, rowAbs: string, digits: string, index: number) => {
      if (rowAbs && !includeAbsolute) return match;
      const before = formula[index - 1] ?? '';
      const after = formula[index + match.length] ?? '';
      if (/[A-Za-z0-9_]/.test(before) || after === '(' || after === '!') return match;
      const row = Number(digits);
      if (!Number.isInteger(row) || row < 1 || row > 1048576) return match;
      const next = shift(row);
      if (next === row) return match;
      return `${columnAbs}${letters}${rowAbs}${next}`;
    },
  );
}

/**
 * 合计行的 SUM 区间要跟着扩到新的最后一行数据行。
 *
 * 模板合计通常写 `SUM(K2:K8)`，8 正好是模板最后一行数据行。
 * 插行后这一行已经移到 `sourceRow + missing`，若只按「插入点之后的引用顺延」
 * 处理，区间结束行 8 不动，合计就漏掉新填的人。
 * 这里只认结束行恰好等于原最后数据行的区间，别的写法不擅自改。
 */
function expandSummarySumRanges(formula: string, sourceRow: number, missing: number): string {
  if (missing <= 0) return formula;
  return formula.replace(
    /(\bSUM\s*\(\s*\$?[A-Z]{1,3}\$?\d+\s*:\s*\$?[A-Z]{1,3}\$?)(\d+)(\s*\))/gi,
    (match, head: string, endRowText: string, tail: string) => {
      if (Number(endRowText) !== sourceRow) return match;
      return `${head}${sourceRow + missing}${tail}`;
    },
  );
}

interface RowExpansionOptions {
  /** 表头行号（1 起） */
  headerRow: number;
  /** 数据真正开始的行号（表头可能占两行，默认表头下一行） */
  dataStartRow?: number;
  /** 本次要填几个人 */
  needed: number;
  /** 用哪几列识别「合计 / 签字」行 */
  summaryColumns: readonly number[];
}

/**
 * 模板留的数据行不够时，按最后一行数据行的样式往下扩到够用。
 *
 * duplicateRow 会连单元格样式、行高一起复制，并把下面的合计行顺延；
 * 它同时把源行的值也复制过来，所以新行的值要清掉，只留下格式，
 * 但公式要按行号改写后重新写回（相对引用跟着行走，合计区间自动顺延）。
 */
function expandTemplateRows(
  worksheet: ExcelJS.Worksheet,
  { headerRow, dataStartRow, needed, summaryColumns }: RowExpansionOptions,
): void {
  const firstDataRow = dataStartRow ?? headerRow + 1;
  let sourceRow = firstDataRow - 1;
  let dataRows = 0;

  for (let rowNumber = firstDataRow; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    if (summaryColumns.some((column) => SUMMARY_PATTERN.test(label(row.getCell(column))))) break;
    dataRows += 1;
    sourceRow = rowNumber;
  }
  if (dataRows >= needed) return;

  const missing = needed - dataRows;
  const originalMaxRow = worksheet.rowCount;

  // 源行公式要往下复制（相对行跟着变），下方原有行的公式要按「插行」规则顺延。
  const sourceFormulas: Array<{ column: number; formula: string }> = [];
  worksheet.getRow(sourceRow).eachCell({ includeEmpty: false }, (cell, column) => {
    const formula = formulaOf(cell);
    if (formula) sourceFormulas.push({ column, formula });
  });
  const shiftedFormulas: Array<{ row: number; column: number; formula: string }> = [];
  for (let rowNumber = sourceRow + 1; rowNumber <= originalMaxRow; rowNumber += 1) {
    worksheet.getRow(rowNumber).eachCell({ includeEmpty: false }, (cell, column) => {
      const formula = formulaOf(cell);
      if (formula) shiftedFormulas.push({ row: rowNumber + missing, column, formula });
    });
  }

  // duplicateRow 不复制行内的横向合并，先记下来，新建的行再补一次。
  // exceljs 的类型把 merges 标成了对象，运行时实际是 'D2:E2' 这样的字符串数组。
  const mergeRanges = worksheet.model.merges as unknown as string[];
  const rowMerges = mergeRanges
    .map((range): { startColumn: number; endColumn: number } | null => {
      const [from, to] = range.split(':');
      if (!from || !to) return null;
      const start = worksheet.getCell(from);
      const end = worksheet.getCell(to);
      // 同样地，exceljs 把 Cell.row/col 标成了 string，运行时其实是数字。
      if (Number(start.row) !== sourceRow || Number(end.row) !== sourceRow) return null;
      return { startColumn: Number(start.col), endColumn: Number(end.col) };
    })
    .filter((item): item is { startColumn: number; endColumn: number } => item !== null);

  worksheet.duplicateRow(sourceRow, missing, true);
  for (let rowNumber = sourceRow + 1; rowNumber <= sourceRow + missing; rowNumber += 1) {
    worksheet.getRow(rowNumber).eachCell({ includeEmpty: true }, (cell) => {
      cell.value = null;
    });
    for (const { startColumn, endColumn } of rowMerges) {
      worksheet.mergeCells(rowNumber, startColumn, rowNumber, endColumn);
    }
    // 公式不能跟着源行的值一起被清掉：按复制下来的相对行号改写。
    for (const { column, formula } of sourceFormulas) {
      worksheet.getRow(rowNumber).getCell(column).value = {
        formula: rewriteFormulaRows(formula, (row) => row + (rowNumber - sourceRow)),
        result: undefined,
      };
    }
  }

  // 原合计行等下方内容被挤到后面，公式里指向插入点之后的行也要顺延；
  // SUM 区间的结束行原本停在最后一行数据行上，要单独扩到新的末行。
  for (const { row, column, formula } of shiftedFormulas) {
    const shifted = rewriteFormulaRows(
      formula,
      (cellRow) => (cellRow >= sourceRow + 1 ? cellRow + missing : cellRow),
      true,
    );
    worksheet.getRow(row).getCell(column).value = {
      formula: expandSummarySumRanges(shifted, sourceRow, missing),
      result: undefined,
    };
  }
}

/**
 * 把表头（含标题行）里的年月改成当前筛选月份。
 *
 * 模板是单位自己的版式，标题常写成「2026 年 11 月工资表」或「2026-11-30」；
 * 每个月导出时手工改模板不现实，所以在填数前统一替换。只动表头以上的行，
 * 数据行里万一有日期也不会被误改。
 */
function replaceMonthInHeader(
  worksheet: ExcelJS.Worksheet,
  headerRow: number,
  month: string,
): void {
  const parsed = /^(\d{4})-(\d{2})$/.exec(month);
  if (!parsed) return;
  const year = parsed[1]!;
  const number = Number(parsed[2]);
  if (!Number.isInteger(number) || number < 1 || number > 12) return;

  const mm = String(number);
  // 原模板写的是 1 月 31 日、换到 2 月时按该月最后一天收口。
  const lastDay = String(new Date(Number(year), number, 0).getDate());
  const rewrite = (text: string): string => {
    let next = text.replace(
      /(\d{4})\s*年\s*(\d{1,2})(?!\d)\s*月(?:\s*(\d{1,2})(?!\d)\s*日)?/gu,
      (_all: string, _oldYear: string, _oldMonth: string, day?: string) =>
        `${year}年${mm}月${day ? `${String(Math.min(Number(day), Number(lastDay)))}日` : ''}`,
    );
    // 2026-11-30 / 2026/11/30 / 2026.11.30
    next = next.replace(
      /(\d{4})\s*([-/.])\s*(\d{1,2})(?!\d)\s*\2\s*(\d{1,2})(?!\d)/gu,
      (_all: string, _oldYear: string, separator: string, _oldMonth: string, day: string) =>
        `${year}${separator}${mm}${separator}${String(Math.min(Number(day), Number(lastDay)))}`,
    );
    // 2026-11 / 2026/11 / 2026.11（后面不跟日）
    next = next.replace(
      /(\d{4})\s*([-/.])\s*(\d{1,2})(?!\d)(?!\s*\2\s*\d)/gu,
      (_all: string, _oldYear: string, separator: string) => `${year}${separator}${mm}`,
    );
    // 只写了月份的标题，如「11 月工资表」。
    return next.replace(
      /(^|[^\d])(\d{1,2})(?!\d)\s*月(?!\s*\d)/gu,
      (_all: string, prefix: string) => `${prefix}${mm}月`,
    );
  };

  for (let rowNumber = 1; rowNumber <= headerRow; rowNumber += 1) {
    worksheet.getRow(rowNumber).eachCell({ includeEmpty: false }, (cell) => {
      const value = cell.value;
      if (typeof value === 'string') {
        const next = rewrite(value);
        if (next !== value) cell.value = next;
        return;
      }
      if (value && typeof value === 'object' && 'richText' in value) {
        const rich = value as { richText?: Array<{ text?: string }> };
        rich.richText?.forEach((part) => {
          if (typeof part.text === 'string') part.text = rewrite(part.text);
        });
      }
    });
  }
}

function writeRow(
  worksheet: ExcelJS.Worksheet,
  rowNumber: number,
  columns: ColumnRoles,
  item: SalarySheetRow,
): void {
  const row = worksheet.getRow(rowNumber);
  const put = (column: number | undefined, value: string | number | null | undefined): void => {
    if (column === undefined) return;
    const cell = row.getCell(column);
    cell.value = value === null || value === undefined ? '' : value;
  };

  put(columns.name, item.name);
  put(columns.project, item.project);
  put(columns.position, item.position);
  put(columns.dailyWage, item.attendanceSalary);
  put(columns.deduction, item.deductionSalary);
  put(columns.actualWage, item.actualSalary);
  put(columns.days, item.monthDays);
  put(columns.finalSalary, item.finalSalary);
  put(columns.actualFinal, item.actualFinalSalary);
  put(columns.diff, item.diff);
  if (columns.paid !== undefined && item.paid !== undefined) {
    put(columns.paid, item.paid ? '已发放' : '未发放');
  }
}

/**
 * 归一人工配置的对应关系：列号只认 1..200 的整数，字段必须在白名单里。
 *
 * 存库的是 JSON 文本，可能被手工改过、也可能是旧版本写进去的；
 * 脏一项就丢掉一项，别让一处笔误把整张工资表导不出来。
 */
export function normalizeTemplateMapping(raw: unknown): TemplateColumnMapping | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as { headerRow?: unknown; columns?: unknown };
  const headerRow = Math.round(Number(value.headerRow ?? 0));
  if (!Number.isInteger(headerRow) || headerRow <= 0 || headerRow > 1000) return null;

  const columns: Partial<Record<number, TemplateColumnValue>> = {};
  if (value.columns && typeof value.columns === 'object') {
    for (const [key, field] of Object.entries(value.columns as Record<string, unknown>)) {
      const column = Number(key);
      if (!Number.isInteger(column) || column <= 0 || column > 200) continue;
      if (typeof field === 'string') {
        if (!(SALARY_TEMPLATE_FIELDS as readonly string[]).includes(field)) continue;
        columns[column] = field as SalaryTemplateField;
        continue;
      }
      // 旧数据只有字段；公式与文本是后加的，按 {formula: '...'} / {text: '...'} 存。
      if (!field || typeof field !== 'object') continue;
      const record = field as { formula?: unknown; text?: unknown };
      const formula = normalizeTemplateFormula(record.formula);
      if (formula) {
        columns[column] = { formula };
        continue;
      }
      const text = parseTemplateText(record.text);
      if (text) columns[column] = { text: serializeTemplateText(text) };
    }
  }
  return Object.keys(columns).length > 0 ? { headerRow, columns } : null;
}

/**
 * 字段 → 这一格该写什么。字符串字段缺值写空串（保留单元格格式），金额缺值也留空。
 * `index` 是本次导出的第几个人（0 起），自增编号按它 +1 生成。
 */
function mappedValue(
  item: SalarySheetRow,
  field: SalaryTemplateField,
  index: number,
): string | number | null {
  switch (field) {
    case 'serialNumber':
      return index + 1;
    case 'idCard':
      return item.idCard ?? '';
    case 'name':
      return item.name;
    case 'mobile':
      return item.mobile ?? '';
    case 'bankName':
      return item.bankName ?? '';
    case 'bankAccount':
      return item.bankAccount ?? '';
    case 'bankCode':
      return item.bankCode ?? '';
    case 'position':
      return item.position;
    case 'monthDays':
      return item.monthDays;
    case 'attendanceSalary':
      return item.attendanceSalary;
    case 'deductionSalary':
      return item.deductionSalary ?? null;
    case 'finalSalary':
      return item.finalSalary;
  }
}

/**
 * 按人工配置的列号填表：列名写得再奇怪（「身份证号码」「开户银行」都行）也能对上，
 * 因为这里不看文字，只看当初在弹窗里怎么配的。
 */
function renderByMapping(
  worksheet: ExcelJS.Worksheet,
  rows: readonly SalarySheetRow[],
  mapping: TemplateColumnMapping,
): RenderedLayout {
  const columns = Object.entries(mapping.columns)
    .map(([key, value]) => ({ column: Number(key), value }))
    .filter((item): item is { column: number; value: TemplateColumnValue } => item.value !== undefined)
    .sort((left, right) => left.column - right.column);
  const fieldColumns = columns.filter(
    (item): item is { column: number; value: SalaryTemplateField } => typeof item.value === 'string',
  );
  const customColumns = columns.filter((item) => typeof item.value !== 'string').map(({ column }) => column);
  // 文本列先解析一次：每行都要用，别在循环里反复解字符串。
  const textSpecs = new Map<number, TemplateTextSpec>();
  for (const { column, value } of columns) {
    if (typeof value === 'string' || !('text' in value)) continue;
    const spec = parseTemplateText(value.text);
    if (spec) textSpecs.set(column, spec);
  }
  // 公式里写 {扣除工资} 这类字段名时，要知道它配在哪一列。
  const fieldColumnIndex = new Map<SalaryTemplateField, number>();
  for (const item of fieldColumns) fieldColumnIndex.set(item.value, item.column);
  const resolveField = (field: SalaryTemplateField): string | null => {
    const column = fieldColumnIndex.get(field);
    return column === undefined ? null : columnLetter(column);
  };
  const dataStartRow = mapping.headerRow + headerSpanRows(worksheet, mapping.headerRow);
  expandTemplateRows(worksheet, {
    headerRow: mapping.headerRow,
    dataStartRow,
    needed: rows.length,
    summaryColumns: columns.map(({ column }) => column),
  });

  let rowNumber = dataStartRow;
  for (let index = 0; index < rows.length; index += 1) {
    const item = rows[index]!;
    const row = worksheet.getRow(rowNumber);
    // 合计 / 签字行：再往下写就会把人名盖到合计上。
    const hitSummary = columns.some(({ column }) => SUMMARY_PATTERN.test(label(row.getCell(column))));
    if (hitSummary) {
      throw new ApiError(
        `模板只留了 ${rowNumber - dataStartRow} 行，本次要填 ${rows.length} 人；请换一份行数够的模板`,
      );
    }
    // 公式里引用的字段没配列时，用这一行这个人的数值顶上（见 resolveFieldValue）。
    const formulaContext: TemplateFormulaContext = {
      rowNumber,
      resolveField,
      resolveFieldValue: (field) => mappedValue(item, field, index),
    };
    for (const { column, value } of columns) {
      const cell = row.getCell(column);
      if (typeof value === 'string') {
        const fieldValue = mappedValue(item, value, index);
        cell.value = fieldValue === null || fieldValue === undefined ? '' : fieldValue;
        continue;
      }
      if ('text' in value) {
        // 文本列：每行都填同一段文字；写了 {你好{5}} 就只填前 5 行，后面留空。
        const spec = textSpecs.get(column);
        if (!spec) continue;
        if (spec.rowLimit !== null && index >= spec.rowLimit) continue;
        cell.value = compileTemplateText(spec, item, index);
        continue;
      }
      // 公式列：{列字母}、{字段名}、{if(...){...}} 都按这一行的实际行号展开。
      // 整条算下来就是一个数（if 已在服务端判完）时直接写数值，格子里不留 `=-200`。
      const formula = compileTemplateFormula(value.formula, formulaContext);
      if (/^-?\d+(?:\.\d+)?$/u.test(formula)) cell.value = Number(formula);
      else cell.value = { formula };
    }
    rowNumber += 1;
  }

  // 对应关系里可能配了自增编号、身份证这类非数值列：只有数值字段才做小计。
  const sumFields: SalaryTemplateField[] = [
    'monthDays',
    'attendanceSalary',
    'deductionSalary',
    'finalSalary',
  ];
  return {
    dataStartRow,
    headerRow: mapping.headerRow,
    deductionColumn: fieldColumns.find(({ value }) => value === 'deductionSalary')?.column,
    customColumns,
    sumColumns: fieldColumns
      .filter(({ value }) => sumFields.includes(value))
      .map(({ column, value }) => ({ column, field: value as keyof SalarySheetRow })),
  };
}

/** 没配对应关系时的老路：按表头文字识别列。 */
function renderByHeader(
  worksheet: ExcelJS.Worksheet,
  rows: readonly SalarySheetRow[],
): RenderedLayout {
  const header = findHeader(worksheet);
  const dataStartRow = header.row + headerSpanRows(worksheet, header.row);
  expandTemplateRows(worksheet, {
    headerRow: header.row,
    dataStartRow,
    needed: rows.length,
    summaryColumns: [header.columns.name],
  });
  let rowNumber = dataStartRow;

  for (const item of rows) {
    // 跳过模板里可能存在的空行？不跳：空行也是人该填的位置，按顺序填下去最可预期。
    const nameCell = worksheet.getRow(rowNumber).getCell(header.columns.name);
    const existing = label(nameCell);
    if (SUMMARY_PATTERN.test(existing)) {
      throw new ApiError(
        `模板只留了 ${rowNumber - dataStartRow} 行，本次要填 ${rows.length} 人；请换一份行数够的模板`,
      );
    }
    writeRow(worksheet, rowNumber, header.columns, item);
    rowNumber += 1;
  }

  const roles = header.columns;
  const candidates: Array<[number | undefined, keyof SalarySheetRow]> = [
    [roles.days, 'monthDays'],
    [roles.dailyWage, 'attendanceSalary'],
    [roles.deduction, 'deductionSalary'],
    [roles.finalSalary, 'finalSalary'],
  ];
  return {
    dataStartRow,
    headerRow: header.row,
    deductionColumn: roles.deduction,
    sumColumns: candidates
      .filter((item): item is [number, keyof SalarySheetRow] => item[0] !== undefined)
      .map(([column, field]) => ({ column, field })),
  };
}

/**
 * 模板里的「考勤最终工资」常写成公式（日工资 × 天数），而系统算的是「再减掉扣除工资」。
 *
 * 导出时保留模板公式，只在末尾补一个「- 扣除工资」：Excel 里点开仍是公式，
 * 显示的却是实发数。模板本来就减过扣除工资的不重复减。
 */
function applyDeductionToFinalFormulas(
  worksheet: ExcelJS.Worksheet,
  rows: readonly SalarySheetRow[],
  layout: RenderedLayout,
): void {
  if (rows.length === 0) return;

  // 表头可能占两行，「考勤最终工资」写在第二行也要认得到。
  const lastHeaderRow = layout.headerRow + headerSpanRows(worksheet, layout.headerRow) - 1;
  const targets: number[] = [];
  for (let rowNumber = layout.headerRow; rowNumber <= lastHeaderRow; rowNumber += 1) {
    worksheet.getRow(rowNumber).eachCell({ includeEmpty: false }, (cell, column) => {
      if (isFinalWageHeader(label(cell)) && !targets.includes(column)) targets.push(column);
    });
  }
  if (targets.length === 0) return;

  rows.forEach((item, index) => {
    const deduction = item.deductionSalary;
    if (deduction === null || deduction === undefined || deduction === 0) return;

    const rowNumber = layout.dataStartRow + index;
    const row = worksheet.getRow(rowNumber);
    const column = layout.deductionColumn;
    const reference = column ? `${columnLetter(column)}${rowNumber}` : String(deduction);
    const existed = column
      ? new RegExp(`\\$?${columnLetter(column)}\\$?${rowNumber}(?!\\d)`, 'i')
      : null;

    for (const targetColumn of targets) {
      // 管理员自己写了公式 / 文本的列，按他的写法来，不再自动追加「- 扣除工资」。
      if (layout.customColumns?.includes(targetColumn)) continue;
      const cell = row.getCell(targetColumn);
      const formula = formulaOf(cell);
      if (!formula) continue;
      // 模板自己的公式已经减过这一格了，别减两遍。
      if (existed?.test(formula)) continue;
      cell.value = {
        formula: `${formula}-${reference}`,
        // 顺手写个缓存值：不写的话某些 Excel/WPS 打开时先显示 0，要按 F9 才出数。
        result: item.finalSalary ?? undefined,
      };
    }
  });
}

/**
 * 在每段数据后插入小计行或打印分页符。
 *
 * 从最后一段往前插，避免前面的插入把后面的行号顶偏。
 * 小计行的样式直接复制该段最后一行数据行（边框、字体、数字格式都跟上），
 * 只有求和字段写数字、第一列写「小计」，其余留空。
 */
function applyTemplatePaging(
  worksheet: ExcelJS.Worksheet,
  layout: RenderedLayout,
  rowCount: number,
  paging: SalarySheetPaging,
): void {
  const pageSize = paging.pageSize;
  if (pageSize <= 0 || rowCount <= 0) return;
  const noBreak = pageSize === -1 || rowCount <= pageSize;
  if (noBreak) return;

  // 每段的最后一行数据行（1 起）、以及段落结束处要插入行的位置。
  const segmentEnds: Array<{ lastDataRow: number; insertAt: number; size: number }> = [];
  for (let end = pageSize; end < rowCount; end += pageSize) {
    segmentEnds.push({
      lastDataRow: layout.dataStartRow + end - 1,
      insertAt: layout.dataStartRow + end,
      size: Math.min(pageSize, end),
    });
  }

  const withSubtotal = paging.summaryEnabled === true;
  const selected = new Set(paging.summaryFields ?? []);

  for (const { lastDataRow, insertAt } of [...segmentEnds].reverse()) {
    if (withSubtotal) {
      worksheet.duplicateRow(lastDataRow, 1, true);
      const subtotalRow = worksheet.getRow(insertAt);
      subtotalRow.eachCell({ includeEmpty: true }, (cell) => {
        cell.value = null;
      });
      // 合计值对这一段的行求和；字段不在本次勾选列表里的留空。
      const firstDataRow = lastDataRow - pageSize + 1;
      for (const { column, field } of layout.sumColumns) {
        if (!selected.has(field)) continue;
        let total = 0;
        for (let rowNumber = firstDataRow; rowNumber <= lastDataRow; rowNumber += 1) {
          const value = worksheet.getRow(rowNumber).getCell(column).value;
          if (typeof value === 'number' && Number.isFinite(value)) {
            total = Math.round((total + value + Number.EPSILON) * 100) / 100;
          }
        }
        subtotalRow.getCell(column).value = total;
      }
      // 第一列写「小计」标识；第一列恰好是求和列时不覆盖数值。
      if (!layout.sumColumns.some(({ column }) => column === 1)) {
        subtotalRow.getCell(1).value = `小计（${pageSize} 人）`;
      }
    } else {
      // ExcelJS 实例的 rowBreaks（TS 声明没暴露，运行时存在）：id = 断开处的上一行行号。
      const breaks = (worksheet as unknown as { rowBreaks: ExcelJS.RowBreak[] }).rowBreaks;
      if (breaks) breaks.push({ id: insertAt - 1, max: 0, min: 0, man: 1 });
    }
  }
}

/**
 * 把工资行填进模板，返回新的工作簿。
 *
 * 两种模式：
 *   · 传了 `mapping`（设置里配过「对应关系」）→ 严格按配置的列号填，其余列一个字节不动；
 *   · 没传 → 沿用按表头文字自动识别，兼容之前上传、还没配对应关系的模板。
 *
 * 模板留的行数不够时不报错，按最后一行数据行的样式自动往下扩，合计行顺延；
 * 这样 7 行模板也能装下 22 个人，且新增行仍是模板里的边框、行高和数字格式。
 */
export async function renderSalaryWorkbook(
  template: Buffer,
  rows: readonly SalarySheetRow[],
  options: {
    mapping?: TemplateColumnMapping | null;
    month?: string;
    paging?: SalarySheetPaging;
  } = {},
): Promise<Buffer> {
  const workbook = await loadWorkbook(template);
  const worksheet = firstWorksheet(workbook);

  const mapping = normalizeTemplateMapping(options.mapping);
  if (options.month) {
    const headerRow = mapping ? mapping.headerRow : findHeader(worksheet).row;
    // 表头占两行时标题可能写在第二行，整个表头区域都要跟着月份走。
    replaceMonthInHeader(worksheet, headerRow + headerSpanRows(worksheet, headerRow) - 1, options.month);
  }
  const layout = mapping
    ? renderByMapping(worksheet, rows, mapping)
    : renderByHeader(worksheet, rows);
  // 先补扣除工资（改的是数据行自己的公式），再插小计行 —— 插入会挪行号。
  applyDeductionToFinalFormulas(worksheet, rows, layout);
  if (options.paging) {
    applyTemplatePaging(worksheet, layout, rows.length, options.paging);
  }

  const buffer = await workbook.xlsx.writeBuffer();
  // exceljs 自带的 @types/node 与项目的 Buffer 泛型不是同一份，按它的签名对齐。
  return Buffer.from(buffer as unknown as ArrayBuffer);
}
