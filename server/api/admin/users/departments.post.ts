/**
 * 分配项目（只改 user_department，主项目取多选的第一项）。
 *
 * 独立节点 `system/user/assignDept`：可以和「编辑」分开授权。
 * 空数组表示「未分配」，是否允许由 service 按当前数据范围判定（非超管不能把人调到范围外）。
 *
 * 两种入参：
 *   · `{ id, departmentIds }`         单条分配（整份重写）；
 *   · `{ ids, departmentIds, mode }`  批量修改，`mode=append` 追加、`replace` 覆盖。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import {
  assignUserDepartments,
  assignUserDepartmentsToMany,
  normalizeUserIds,
} from '../../../utils/auth/user-service';

function readDepartmentIds(raw: unknown): number[] {
  return [
    ...new Set(
      (Array.isArray(raw) ? raw : [])
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item > 0),
    ),
  ];
}

export default defineAdminHandler('system/user/assignDept', async (event, context) => {
  const body = (await readBody(event)) as
    | { id?: unknown; ids?: unknown; departmentIds?: unknown; mode?: unknown }
    | undefined;
  const departmentIds = readDepartmentIds(body?.departmentIds);
  const mode = body?.mode === 'append' ? 'append' : 'replace';

  if (body?.ids === undefined) {
    const id = Number(body?.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError('缺少账号 id');
    await assignUserDepartments(context, id, departmentIds);
    return ok({ id });
  }

  const ids = normalizeUserIds(body.ids);
  const updated = await assignUserDepartmentsToMany(context, ids, departmentIds, mode);
  return ok({ updated });
});
