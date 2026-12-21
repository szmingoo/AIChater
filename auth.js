import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const scryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const cookieName = 'aichat_session';
const sessionSeconds = 7 * 24 * 60 * 60;
const dummyHash = `${'0'.repeat(32)}:${'0'.repeat(64)}`;

export function credentials({ username, password }) {
  const name = typeof username === 'string' ? username.normalize('NFKC').trim() : '';
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]{2,31}$/u.test(name)) {
    throw Object.assign(new Error('用户名需为 3 到 32 个字符，以字母、汉字或数字开头，可包含下划线、点和连字符。'), { status: 400 });
  }
  if (typeof password !== 'string' || [...password].length < 6 || [...password].length > 128) {
    throw Object.assign(new Error('密码长度须为 6 到 128 个字符。'), { status: 400 });
  }
  return { username: name, usernameKey: name.toLowerCase(), password };
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, 32, scryptOptions);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export async function verifyPassword(password, stored = dummyHash) {
  const [salt, hash] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  const candidate = await derive(password, salt, 32, scryptOptions);
  return timingSafeEqual(candidate, hash);
}

export function sessionHash(req) {
  const token = req.headers.cookie?.match(/(?:^|;\s*)aichat_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  return token ? createHash('sha256').update(token).digest('hex') : null;
}

export function hasEvaluationToken(req, expected) {
  const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/i)?.[1];
  if (!token) return false;
  return timingSafeEqual(createHash('sha256').update(token).digest(), createHash('sha256').update(expected).digest());
}

export function accountEvaluationTokenHash(req) {
  const token = req.headers.authorization?.match(/^Bearer (aichat_eval_[a-f0-9]{64})$/i)?.[1];
  return token ? createHash('sha256').update(token).digest('hex') : null;
}

export function createAccountEvaluationToken() {
  const token = 'aichat_eval_' + randomBytes(32).toString('hex');
  return { token, hash: createHash('sha256').update(token).digest('hex') };
}

function cookie(token, maxAge) {
  return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

export function beginSession(store, req, userId) {
  const token = randomBytes(32).toString('hex');
  const hash = createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  store.createSession(hash, userId, now, now + sessionSeconds * 1000, sessionHash(req));
  return cookie(token, sessionSeconds);
}

export function endSession(store, req) {
  const hash = sessionHash(req);
  if (hash) store.deleteSession(hash);
  return cookie('', 0);
}
