/**
 * 读模板的列对应关系。
 *
 * 返回模板表头文字（左侧列表）+ 每列当前配的字段（右侧下拉），
 * 没保存过的列给出按列名猜出来的建议值。
 */
import { defineAdminHandler } from '../../../../utils/auth/handler';
import { ApiError, ok } from '../../../../utils/http';
import { getSalaryTemplateMapping } from '../../../../utils/auth/salary-template';

export default defineAdminHandler('business/salary/index', async (event) => {
  const id = Number(getQuery(event).id ?? 0);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('模板不存在');

  return ok(await getSalaryTemplateMapping(id));
});
