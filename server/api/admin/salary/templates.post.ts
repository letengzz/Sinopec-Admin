/**
 * 上传工资表导出模板（一次一个文件）。
 *
 * 多选上传由前端循环调用：一个请求一个模板，失败时能准确说是哪个文件没成。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { MAX_SALARY_TEMPLATE_BYTES, saveSalaryTemplate } from '../../../utils/auth/salary-template';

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

    const template = await saveSalaryTemplate(file.data, fileName, {
      id: context.admin.id,
      username: context.admin.username,
      nickname: context.admin.nickname,
    });
    return ok(template);
  },
);
