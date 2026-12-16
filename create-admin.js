import { readFileSync } from 'node:fs';
import { credentials, hashPassword } from './auth.js';
import { dataDirectory } from './knowledge.js';
import { openStore } from './store.js';

if (process.stdin.isTTY && !process.env.AICHAT_ADMIN_PASSWORD) {
  console.error('请通过标准输入或 AICHAT_ADMIN_PASSWORD 提供管理员密码。');
  process.exit(1);
}

const input = process.env.AICHAT_ADMIN_PASSWORD ?? readFileSync(0, 'utf8').replace(/\r?\n$/, '');
const { password } = credentials({ username: 'admin', password: input });
const passwordHash = await hashPassword(password);
const store = openStore(dataDirectory);
try {
  const { created, claimed } = store.provisionAdmin(passwordHash);
  console.log(`${created ? '已创建 admin 账号' : 'admin 账号已存在'}，归入 ${claimed} 个旧会话。`);
} finally {
  store.close();
}
