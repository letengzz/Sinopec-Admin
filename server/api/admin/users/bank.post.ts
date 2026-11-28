/**
 * 查看单个账号的完整涉密资料（开户行 / 工资账号 / 行号 / 身份证号）。
 *
 * 列表、详情、导出默认只给脱敏值；只有明确点「查看完整」或打开编辑弹窗时
 * 才走这个接口。用 POST 是为了让框架自动写操作日志 —— 谁在什么时候看了谁的
 * 工资卡，必须留痕。日志里的这些字段会被 `sanitizeForLog` 打码。
 *
 * 三个额外的闸门，专门用来对付「有编辑权限的人批量拖库」：
 *   1. 频控：同一账号每分钟最多 N 次，脚本按 id 逐个拉会被限速；
 *   2. 不缓存：响应头 no-store，避免明文停在代理 / 浏览器磁盘缓存里；
 *   3. 单条：一次只允许查一个 id，不能「传个数组查全表」。
 */
import { defineAdminHandler } from '../../../utils/auth/handler';
import { ApiError, ok } from '../../../utils/http';
import { getUserBankInfo } from '../../../utils/auth/user-service';
import { consumeRateLimit } from '../../../utils/rate-limit';

/**
 * 每分钟允许的明文查看次数。
 *
 * 正常操作（逐个核对、编辑时自动回填）一分钟不会超过十几次；
 * 20 次既够用，又能把「遍历全库」从几分钟拖成几小时。
 */
const REVEAL_LIMIT = 20;
const REVEAL_WINDOW_MS = 60_000;

export default defineAdminHandler(
  // 明文涉密资料属于编辑级敏感信息：只读权限看不到，且每次查看都留痕。
  { node: 'system/user/edit', log: 'auth.user.bankRevealLog' },
  async (event, context) => {
    const body = (await readBody(event)) as { id?: unknown } | undefined;
    const id = Number(body?.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError('缺少账号 id');

    const limit = consumeRateLimit(`reveal:${context.admin.id}`, REVEAL_LIMIT, REVEAL_WINDOW_MS);
    if (!limit.allowed) {
      setResponseHeader(event, 'retry-after', Math.ceil(limit.retryAfterMs / 1000));
      throw new ApiError(
        `查看过于频繁，请 ${Math.ceil(limit.retryAfterMs / 1000)} 秒后再试（涉密资料会被审计）`,
      );
    }

    // 明文绝不进任何缓存层：no-store 同时覆盖浏览器与中间代理。
    setResponseHeader(event, 'cache-control', 'no-store, no-cache, must-revalidate, private');
    setResponseHeader(event, 'pragma', 'no-cache');

    return ok(await getUserBankInfo(context, id));
  },
);
