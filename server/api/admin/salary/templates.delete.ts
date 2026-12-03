/** 删除工资导出模板。删除后设置里就选不到它了。 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { deleteSalaryTemplate } from '../../../utils/auth/salary-template';

export default defineAdminHandler(
  { node: 'business/salary/edit', log: '删除工资导出模板' },
  async (event) => {
    const query = getQuery(event);
    const id = Number(query.id ?? 0);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError('模板不存在');

    await deleteSalaryTemplate(id);
    return ok({ id });
  },
);
