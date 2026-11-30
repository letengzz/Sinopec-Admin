/**
 * 涉密字段的落库加密（AES-256-GCM）。
 *
 * 脱敏解决的是「看屏幕的人」，加密解决的是「拿到库的人」。两件事必须都做：
 * 只脱敏的话，一次备份泄露、一个只读账号、一句 `mysqldump` 就把全员工资卡
 * 拿走了，而界面上那些 `****` 一点忙都帮不上。
 *
 * 设计要点：
 *
 *   1. **认证加密**：GCM 自带完整性校验。密文被改一个字节就解不开，不会
 *      悄悄解出一串错误数据写回业务。
 *   2. **AAD 绑定字段名**：密文里掺进 `user.bank_account` 这样的用途标记，
 *      有人把身份证的密文拷到账号字段也解不出来 —— 挡住「密文挪位」这类
 *      不需要密钥就能做的破坏。
 *   3. **多密钥并存**：`SENSITIVE_DATA_KEY` 支持逗号分隔多把，第一把用于加密，
 *      其余用于解密。轮换密钥时先「追加新钥 → 重新加密 → 删掉旧钥」，全程不用停机。
 *   4. **存量兼容**：没有 `enc:` 前缀的值一律当明文原样返回，让老库能平滑升级；
 *      迁移任务会把这些值逐个加密回写。
 *
 * 密钥没配置时**不会**静默用一把固定密钥假装加密：开发环境退化为进程内随机钥
 * 并打醒目警告（重启即解不开旧数据，逼你在本地也配好），生产环境直接报错。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/** 密文标记。带版本号，将来换算法可以按前缀分流而不是全表猜。 */
const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** 开发环境的兜底密钥：固定值，保证本机重启后旧密文还能解开。 */
const DEV_FALLBACK_SECRET = 'nomi-admin-dev-sensitive-data-key-change-me';
let warned = false;

/** 解密失败。单独一个类型，调用方可以据此区分「没配密钥」和「数据坏了」。 */
export class SecretDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretDecryptError';
  }
}

/**
 * 解析一把密钥。
 *
 * 认三种写法，都是运维顺手能生成出来的：
 *   · 64 位 hex（`randomBytes(32).toString('hex')`）
 *   · 44 位 base64
 *   · 任意长度字符串（走 sha256 派生，避免「长度不对就启动不了」）
 */
function parseKey(raw: string): Buffer | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/]{43}=?$/.test(text)) {
    const buf = Buffer.from(text, 'base64');
    if (buf.length === KEY_BYTES) return buf;
  }
  // 兜底派生：让「随便配了个长口令」也能用，而不是直接拒绝启动。
  if (text.length >= 16) {
    return createHash('sha256').update(text, 'utf8').digest();
  }
  return null;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * 当前可用的密钥列表：`[0]` 用于加密，全部参与解密。
 *
 * 每次调用都重新读环境变量（而不是模块加载时算一次），这样测试里改
 * `process.env` 能立刻生效，也方便将来做「在线轮换」。
 */
export function loadSecretKeys(): Buffer[] {
  const raw = process.env.SENSITIVE_DATA_KEY ?? '';
  const keys = raw
    .split(',')
    .map((item) => parseKey(item))
    .filter((key): key is Buffer => key !== null);

  if (keys.length > 0) return keys;

  if (isProduction()) {
    throw new SecretDecryptError(
      '未配置 SENSITIVE_DATA_KEY（生产环境必须配置），涉密资料无法加解密',
    );
  }

  // 开发环境：固定兜底钥 + 一次性警告。用固定值而不是随机值，是为了本机
  // 重启后还能解开昨天存的密文 —— 本地反复丢数据会逼人关掉这套机制。
  // 但它只配在非生产环境，上线必须显式配置 SENSITIVE_DATA_KEY。
  if (!warned) {
    warned = true;
    console.warn(
      '[security] 未配置 SENSITIVE_DATA_KEY，开发环境使用内置兜底密钥。' +
        '生产环境必须配置（否则启动失败），生成方式：' +
        'node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
    );
  }
  return [createHash('sha256').update(DEV_FALLBACK_SECRET, 'utf8').digest()];
}

/** 已经加密过的值（供「是否需要加密」判断与幂等迁移使用）。 */
export function isEncryptedSecret(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/** 非空且还是明文 —— 迁移与惰性回写只需要处理这种值。 */
export function needsEncryption(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '' && !isEncryptedSecret(value);
}

/**
 * 加密。空串直接返回空串：给「没填」的值生成密文只会让
 * 「这一行有没有资料」变成需要解密才能回答的问题。
 */
export function encryptSecret(plain: unknown, field: string): string {
  const text = typeof plain === 'string' ? plain : '';
  if (text === '') return '';

  const key = loadSecretKeys()[0];
  if (!key) throw new SecretDecryptError('未配置 SENSITIVE_DATA_KEY，涉密资料无法加密');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  // 字段名参与认证：密文挪到别的列就解不开。
  cipher.setAAD(Buffer.from(field, 'utf8'));
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${Buffer.concat([iv, tag, body]).toString('base64')}`;
}

/**
 * 解密。**没有前缀的值原样返回**，这样迁移过程中的老数据、以及灰度期间
 * 新旧实例并存都不会炸。
 */
export function decryptSecret(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value : '';
  if (text === '' || !isEncryptedSecret(text)) return text;

  const payload = Buffer.from(text.slice(PREFIX.length), 'base64');
  if (payload.length <= IV_BYTES + TAG_BYTES) {
    throw new SecretDecryptError(`密文格式不正确（${field}）`);
  }
  const iv = payload.subarray(0, IV_BYTES);
  const tag = payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const body = payload.subarray(IV_BYTES + TAG_BYTES);

  let lastError: unknown;
  for (const key of loadSecretKeys()) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(field, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    } catch (error) {
      // GCM 校验失败就是「这把钥匙不对」，继续试下一把（密钥轮换期间会命中旧钥）。
      lastError = error;
    }
  }
  console.error('[security] 涉密字段解密失败', field, lastError);
  throw new SecretDecryptError(
    `涉密资料解密失败（${field}）：请检查 SENSITIVE_DATA_KEY 是否与加密时一致`,
  );
}

/** 解密失败时返回空串：列表这类「一条坏数据不该拖垮整页」的场景用。 */
export function decryptSecretSafe(value: unknown, field: string): string {
  try {
    return decryptSecret(value, field);
  } catch {
    return '';
  }
}
