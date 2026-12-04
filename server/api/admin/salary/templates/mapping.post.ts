/**
 * 保存模板的列对应关系（整表覆盖）。
 *
 * 记的是「第几列填什么」而不是表头文字：模板里的列名写成「身份证号码」「开户银行」
 * 也能对上，也不用担心同名列只在第一列生效这类事。
 */
import { defineAdminHandler } from '../../../../utils/auth/handler';
import { ApiError, ok } from '../../../../utils/http';
import { saveSalaryTemplateMapping } from '../../../../utils/auth/salary-template';

interface MappingBody {
  id?: unknown;
  headerRow?: unknown;
  columns?: unknown;
}

export default defineAdminHandler(
  { node: 'business/salary/edit', log: '保存工资模板对应关系' },
  async (event) => {
    const body = (await readBody<MappingBody>(event)) ?? {};
    const id = Number(body.id ?? 0);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError('模板不存在');

    const result = await saveSalaryTemplateMapping(id, {
      headerRow: body.headerRow,
      columns: body.columns,
    });
    return ok(result);
  },
);
