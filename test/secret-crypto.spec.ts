/**
 * 涉密字段加解密的单测。
 *
 * 这一层的错法都很安静：加密了但解不开、解开了却是错的数据、换个列还能解 ——
 * 都要等线上真正要看工资卡时才暴露。所以把每条边界都钉在测试里。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decryptSecret,
  decryptSecretSafe,
  encryptSecret,
  isEncryptedSecret,
  needsEncryption,
  SecretDecryptError,
} from '../server/utils/security/secret-crypto';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const FIELD = 'user.bank_account';

describe('secret-crypto', () => {
  const original = process.env.SENSITIVE_DATA_KEY;

  beforeEach(() => {
    process.env.SENSITIVE_DATA_KEY = KEY_A;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.SENSITIVE_DATA_KEY;
    else process.env.SENSITIVE_DATA_KEY = original;
  });

  it('加密后能原样解回来，且密文不以明文片段出现', () => {
    const plain = '6222021234567890123';
    const cipher = encryptSecret(plain, FIELD);
    expect(isEncryptedSecret(cipher)).toBe(true);
    expect(cipher).not.toContain(plain);
    expect(decryptSecret(cipher, FIELD)).toBe(plain);
  });

  it('同一明文两次加密得到不同密文（每次随机 IV）', () => {
    const a = encryptSecret('6222021234567890123', FIELD);
    const b = encryptSecret('6222021234567890123', FIELD);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, FIELD)).toBe(decryptSecret(b, FIELD));
  });

  it('空串不加密：没有资料就不该产生密文', () => {
    expect(encryptSecret('', FIELD)).toBe('');
    expect(encryptSecret(undefined, FIELD)).toBe('');
    expect(needsEncryption('')).toBe(false);
  });

  it('没有 enc: 前缀的历史明文原样返回，保证升级期间不炸', () => {
    expect(decryptSecret('6222021234567890123', FIELD)).toBe('6222021234567890123');
    expect(needsEncryption('6222021234567890123')).toBe(true);
  });

  it('密文挪到别的字段解不开（AAD 绑定用途）', () => {
    const cipher = encryptSecret('110101199003071234', 'user.id_card');
    expect(() => decryptSecret(cipher, FIELD)).toThrow(SecretDecryptError);
  });

  it('密文被篡改一个字节就解不开，而不是解出错数据', () => {
    const cipher = encryptSecret('6222021234567890123', FIELD);
    const prefix = 'enc:v1:';
    const body = Buffer.from(cipher.slice(prefix.length), 'base64');
    body[body.length - 1] ^= 0xff;
    const tampered = `${prefix}${body.toString('base64')}`;
    expect(() => decryptSecret(tampered, FIELD)).toThrow(SecretDecryptError);
    // 列表这类场景用 safe 版本：一条坏数据只让这一格变空，不拖垮整页。
    expect(decryptSecretSafe(tampered, FIELD)).toBe('');
  });

  it('多密钥并存：换钥后旧密文仍能解，新数据用新钥加密', () => {
    const oldCipher = encryptSecret('6222021234567890123', FIELD);
    // 轮换：新钥在前用于加密，旧钥留在后面用于解密。
    process.env.SENSITIVE_DATA_KEY = `${KEY_B},${KEY_A}`;
    expect(decryptSecret(oldCipher, FIELD)).toBe('6222021234567890123');

    const newCipher = encryptSecret('6222021234567890123', FIELD);
    // 只留新钥也能解开新密文，说明新数据确实是用第一把钥匙加的。
    process.env.SENSITIVE_DATA_KEY = KEY_B;
    expect(decryptSecret(newCipher, FIELD)).toBe('6222021234567890123');
  });

  it('密钥完全不匹配时报错，而不是悄悄返回空', () => {
    const cipher = encryptSecret('6222021234567890123', FIELD);
    process.env.SENSITIVE_DATA_KEY = KEY_B;
    expect(() => decryptSecret(cipher, FIELD)).toThrow(/解密失败/);
  });
});
