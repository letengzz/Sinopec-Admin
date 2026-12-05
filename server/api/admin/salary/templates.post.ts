/**
 * 上传工资表导出模板（一次一个文件）。
 *
 * 多选上传由前端循环调用：一个请求一个模板，失败时能准确说是哪个文件没成。
 * 模板按项目区分：`departmentId` 传当前筛选的项目，落库后只在那个项目的模板列表里出现。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import {
  MAX_SALARY_TEMPLATE_BYTES,
  saveSalaryTemplate,
} from '../../../utils/auth/salary-template';
import {
  assertDepartmentScopeAllows,
  resolveDepartmentScope,
} from '../../../utils/auth/department-scope';

/** multipart 的普通字段都是字节，按 UTF-8 读回来再转数字。 */
function formNumber(parts: Awaited<ReturnType<typeof readMultipartFormData>>, name: string): number {
  const part = parts?.find((item) => item.name === name && !item.filename);
  if (!part) return 0;
  const value = Math.round(Number(Buffer.from(part.data).toString('utf8')));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export default defineAdminHandler(
  { node: 'business/salary/edit', log: '上传工资导出模板' },
  async (event, context) => {
    const parts = await readMultipartFormData(event);
    const file = parts?.find((item) => item.name === 'file' && item.filename);
    if (!file) throw new ApiError('请选择要上传的工资表模板');

    const fileName = file.filename ?? '';
    if (file.data.length > MAX_SALARY_TEMPLATE_BYTES) {
      throw new ApiError(
        `模板文件不能超过 ${Math.round(MAX_SALARY_TEMPLATE_BYTES / 1024 / 1024)}MB`,
      );
    }

    const departmentId = formNumber(parts, 'departmentId');
    if (departmentId > 0) {
      assertDepartmentScopeAllows(await resolveDepartmentScope(context), departmentId);
    }

    const template = await saveSalaryTemplate(
      file.data,
      fileName,
      {
        id: context.admin.id,
        username: context.admin.username,
        nickname: context.admin.nickname,
      },
      departmentId,
    );
    return ok(template);
  },
);
