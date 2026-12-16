import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = process.env.CHAT_DATA_DIR || fileURLToPath(new URL('./data/', import.meta.url));
let cachedKey = null;

function key() {
  if (cachedKey) return cachedKey;
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'secrets.key');
  if (existsSync(path)) {
    const stored = readFileSync(path);
    if (stored.length !== 32) throw new Error('本地密钥文件损坏，请删除 data/secrets.key 后重新配置。');
    cachedKey = stored;
  } else {
    cachedKey = randomBytes(32);
    writeFileSync(path, cachedKey, { mode: 0o600 });
  }
  return cachedKey;
}

export function encryptSecret(value) {
  if (!value) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(payload) {
  if (!payload) return '';
  const [iv, tag, content] = String(payload).split(':').map((part) => Buffer.from(part ?? '', 'base64'));
  if (!iv?.length || !tag?.length) throw new Error('保存的凭据格式无效，请重新填写。');
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(content), decipher.final()]).toString('utf8');
}
