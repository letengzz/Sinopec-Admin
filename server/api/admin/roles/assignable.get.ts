/**
 * 可分配的角色（账号表单、分配角色弹窗的下拉）。
 *
 * 为什么单独一个接口，而不是复用 `GET /api/admin/roles/list`：
 * 后者要求 `system/role/index`（角色管理页的查看节点）。只被授予
 * `system/user/add` / `system/user/edit` / `system/user/assignRole` 的人
 * 也需要选角色，否则表单里角色为空、根本存不下去；而他们本来就不该看到
 * 角色管理的全部字段（规则、成员数等）。
 *
 * 节点用「或」：三个入口任一即可，服务端仍会按 `canAssignRole` 过滤掉
 * 超出自己权限范围的角色。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { listAssignableRoles } from '../../../utils/auth/role-service';

export default defineAdminHandler(
  { node: ['system/user/add', 'system/user/edit', 'system/user/assignRole'], relation: 'or' },
  async (_event, context) => {
    const list = await listAssignableRoles(context);
    return { list, total: list.length };
  },
);
