/**
 * 账号 ↔ 项目的关系：只存在 `user_department` 一张表。
 *
 * 历史：以前 `user.department_id` 存「主项目」，`user_department` 存全部归属，两处各写各的。
 * Excel 批量导入只写了列、没写映射表，页面按映射表读，于是导进来的整批人「消失」了。
 * 2026-12-02 迁移把列里的值补进映射表并删掉了那一列，之后：
 *   · 归属 = `user_department` 里的行；
 *   · 主项目 = 其中 `is_primary = 1` 的那一行（登录归属、数据范围的根）。
 */

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

/**
 * 「主项目」取值片段，可直接放进 SELECT。
 *
 * 用相关子查询而不是 JOIN：调用方的 FROM 有的带别名（`u`）、有的是裸表名，
 * 子查询只要求传对别名，不会把 `department_id` 变成有歧义的列，也不用改动
 * 那些已经写好的 where 条件。
 */
export function primaryDepartmentSql(userAlias = '`user`'): string {
  return (
    '(SELECT ud.`department_id` FROM `user_department` ud ' +
    `WHERE ud.\`user_id\` = ${userAlias}.\`id\` AND ud.\`is_primary\` = 1 LIMIT 1)`
  );
}

/** 整份重写某个账号的项目归属：第一个是主项目，其余是附加项目。 */
export async function syncUserDepartments(
  connection: Queryable,
  userId: number,
  departmentIds: readonly number[],
): Promise<void> {
  await connection.query('DELETE FROM `user_department` WHERE `user_id` = ?', [userId]);
  const unique = [...new Set(departmentIds)].filter((id) => Number.isInteger(id) && id > 0);
  if (unique.length === 0) return;
  await connection.query(
    'INSERT INTO `user_department` (`user_id`,`department_id`,`is_primary`) VALUES ?',
    [unique.map((id, index) => [userId, id, index === 0 ? 1 : 0])],
  );
}

/**
 * 只补不删地写入归属（导入用）。
 *
 * 导入的行可能只说「这个人在 A 项目」，此时既不该把他在 B 项目的归属删掉，
 * 也不该动已有的主项目 —— 只有账号当前还没有主项目时才把它标成主项目。
 */
export async function insertUserDepartments(
  connection: Queryable,
  userId: number,
  departmentIds: readonly number[],
): Promise<void> {
  const unique = [...new Set(departmentIds)].filter((id) => Number.isInteger(id) && id > 0);
  if (unique.length === 0) return;
  await connection.query(
    'INSERT IGNORE INTO `user_department` (`user_id`,`department_id`,`is_primary`) VALUES ?',
    [unique.map((id) => [userId, id, 0])],
  );
}

/** 把某个账号的主项目指向指定部门（该部门必须先存在于它的归属里）。 */
export async function setPrimaryDepartment(
  connection: Queryable,
  userId: number,
  departmentId: number,
): Promise<void> {
  await connection.query('UPDATE `user_department` SET `is_primary` = 0 WHERE `user_id` = ?', [
    userId,
  ]);
  await connection.query(
    'UPDATE `user_department` SET `is_primary` = 1 WHERE `user_id` = ? AND `department_id` = ?',
    [userId, departmentId],
  );
}
