// 敏感信息扫描器测试：确认公网 IP/私钥/token/server.txt 会被拦截，回环与私网地址放行，且输出已脱敏。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCANNER = path.join(ROOT, 'scripts', 'check-sensitive.mjs');
let failed = 0;
function check(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
  if (!cond) failed++;
}
function run(tmp, files) {
  return spawnSync(process.execPath, [SCANNER, '--root', tmp, '--files', ...files], { encoding: 'utf8' });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-sensitive-'));
try {
  const publicIp = ['203', '0', '113', '7'].join('.');
  const fakeGh = ['gh', 'p_', 'a'.repeat(36)].join('');
  const privateKey = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');

  fs.writeFileSync(path.join(tmp, 'leak.txt'), `server = http://${publicIp}\n`);
  let r = run(tmp, ['leak.txt']);
  check(r.status === 1, '公网 IPv4 被拦截');
  check(r.stderr.includes('PUBLIC_IP'), '输出标注 PUBLIC_IP');
  check(!r.stderr.includes(publicIp), '输出不包含原始公网 IP（已脱敏）');

  fs.writeFileSync(path.join(tmp, 'safe.txt'), [
    'http://127.0.0.1:18741',
    'http://10.0.0.8',
    'http://192.168.1.9',
    'http://172.16.3.4',
    'http://0.0.0.0:3000',
    'http://[::1]:8080',
  ].join('\n'));
  r = run(tmp, ['safe.txt']);
  check(r.status === 0, '回环与私网地址放行');

  fs.writeFileSync(path.join(tmp, 'key.txt'), privateKey + '\n');
  r = run(tmp, ['key.txt']);
  check(r.status === 1 && r.stderr.includes('PRIVATE_KEY'), '私钥块被拦截');

  fs.writeFileSync(path.join(tmp, 'token.txt'), fakeGh + '\n');
  r = run(tmp, ['token.txt']);
  check(r.status === 1 && r.stderr.includes('TOKEN'), '常见 token 被拦截');
  check(!r.stderr.includes(fakeGh), 'token 输出已脱敏');

  fs.mkdirSync(path.join(tmp, 'android'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'android', 'server.txt'), 'server=https://example.invalid\n');
  r = run(tmp, ['android/server.txt']);
  check(r.status === 1 && r.stderr.includes('SENSITIVE_FILE'), 'server.txt 被拦截');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n敏感信息扫描器测试全部通过');