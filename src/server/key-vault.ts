import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * 加密用户的模型密钥。
 *
 * 每个密钥用单独的随机密钥加密，随机密钥再用主密钥加密。主密钥只在后台的配置里，不进数据库和备份，
 * 所以只拿到数据库的人解不开。加密时绑定了用户和供应商，把密文搬到别人名下也解不开。
 */
export class KeyVault {
  constructor(private readonly masterKey: Buffer) {
    if (masterKey.length !== 32) throw new Error('主密钥必须是 32 字节');
  }

  seal(userId: string, provider: string, secret: string): { wrappedKey: Buffer; ciphertext: Buffer } {
    const context = `${userId}:${provider}`;
    const key = randomBytes(32);
    return { wrappedKey: encrypt(this.masterKey, key, context), ciphertext: encrypt(key, Buffer.from(secret), context) };
  }

  open(userId: string, provider: string, sealed: { wrappedKey: Buffer; ciphertext: Buffer }): string {
    const context = `${userId}:${provider}`;
    return decrypt(decrypt(this.masterKey, sealed.wrappedKey, context), sealed.ciphertext, context).toString();
  }
}

/** 结果依次为：12 字节随机数、16 字节校验码、密文。 */
function encrypt(key: Buffer, plain: Buffer, context: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function decrypt(key: Buffer, sealed: Buffer, context: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(context)).setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}
