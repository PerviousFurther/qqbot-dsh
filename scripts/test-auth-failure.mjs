// Verify the auth-failure hook: a 400 from the token endpoint fires
// onAuthFailure once, and setCredentials() resets the flag and refetches.
// NOTE: axios v1 ships separate ESM/CJS builds; QQBot/ (CJS) uses a different
// instance than official.ts (ESM import), so patch both.
import { createRequire } from 'node:module';
import axios from 'axios';
import { QQBotClient } from '../packages/qqbot-host/src/official.ts';

const cjsAxios = createRequire(import.meta.url)('axios');

let failNext = true;
let tokenCalls = 0;
const postStub = async (url) => {
  if (url.includes('getAppAccessToken')) {
    tokenCalls++;
    if (failNext) {
      const err = new Error('Request failed with status code 400');
      err.response = { status: 400 };
      throw err;
    }
    return { data: { access_token: 'ok-token', expires_in: 7200 } };
  }
  throw new Error(`unexpected post ${url}`);
};
axios.post = postStub;
cjsAxios.post = postStub;
axios.get = async () => {
  throw new Error('should not reach gateway fetch while token fails');
};
cjsAxios.get = axios.get;

const failures = [];
const bot = new QQBotClient({
  qq: '1',
  appId: 'bad-app',
  clientSecret: 'bad-secret',
  sandbox: true,
  reconnectDelayMs: 60000,
  onAuthFailure: (msg) => failures.push(msg),
});

await new Promise((r) => setTimeout(r, 300));
console.log(failures.length === 1 ? 'PASS  400 触发 onAuthFailure 一次' : `FAIL  onAuthFailure 次数 ${failures.length}`);
console.log(failures[0]?.includes('400') ? 'PASS  回调携带错误信息' : `FAIL  回调信息 ${failures[0]}`);

// setCredentials: 重置通知标记并强制重新取 token
failNext = false;
bot.setCredentials('good-app', 'good-secret');
await new Promise((r) => setTimeout(r, 300));
console.log(tokenCalls >= 2 ? `PASS  setCredentials 后重新取 token（${tokenCalls} 次）` : `FAIL  token 次数 ${tokenCalls}`);
console.log(failures.length === 1 ? 'PASS  新凭据成功后不再重复通知' : `FAIL  通知次数 ${failures.length}`);

bot.close();
process.exit(failures.length === 1 && tokenCalls >= 2 ? 0 : 1);
