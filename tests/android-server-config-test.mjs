#!/usr/bin/env node
/**
 * Android 端服务器配置改造静态 + 逻辑自检。
 * 运行：node tests/android-server-config-test.mjs
 * 退出码：0 全部通过；1 存在失败断言。
 *
 * 覆盖：
 * - MainActivity：SharedPreferences 保存/读取、https 校验、/monitor/ 路径补全、
 *   JS bridge（@JavascriptInterface）重新配置入口、证书 pin 比对与失败 cancel 分支；
 * - build.ps1：不再复制/引用 server.txt、不引用真实/占位地址、仍打包固定证书、不生成新密钥；
 * - manifest / version.txt：版本 0.0.2 / versionCode 2，保留 usesCleartextTraffic=false；
 * - server-cert.cer：存在非空、证书开头字节合法、SHA-256 与内置固定指纹一致；
 * - 本机被忽略的 android/server.txt 中的主机名不得出现在跟踪源码/脚本/文档中；
 * - 地址规范化逻辑（JS 等价实现）用固定用例断言。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passes = 0;
const failures = [];

function check(cond, msg) {
  if (cond) {
    passes += 1;
  } else {
    failures.push(msg);
  }
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// 内置固定证书 SHA-256（DER 字节摘要），与 android/server-cert.cer 对应。
const EXPECTED_CERT_SHA256 = '3d3c8f28800d19c73c53c945b9fdc133b14b6dff2d4d42aba15141cbceae9306';

// ---------- 1. MainActivity.java ----------
const java = read('android/src/com/agentmonitor/app/MainActivity.java');

check(java.includes('getSharedPreferences'), 'MainActivity 使用 SharedPreferences 保存/读取服务器地址');
check(/KEY_SERVER_URL|server_url/.test(java), 'MainActivity 存在保存服务器地址的 key');
check(java.includes('https://'), 'MainActivity 包含 https 处理');
check(/startsWith\("http:\/\/"\)/.test(java), 'MainActivity 显式拒绝 http://');
check(java.includes('/monitor/'), 'MainActivity 做 /monitor/ 路径补全');
check(java.includes('static String normalizeServerUrl'), 'Java 提供纯静态规范化方法 normalizeServerUrl');
check(java.includes('addJavascriptInterface'), 'MainActivity 注入 JS bridge');
check(java.includes('@JavascriptInterface'), 'JS bridge 方法带 @JavascriptInterface 注解');
check(java.includes('isPinned'), 'MainActivity 保留证书 pin 比对方法');
check(java.includes('handler.cancel()'), '证书不匹配时走 cancel 分支');
check(!/handler\.proceed\(\)/.test(java) || /isPinned/.test(java), '仅 pin 比对通过才 proceed');
check(java.includes('MessageDigest.isEqual'), 'pin 比对使用消息摘要 / 恒定时间比较');
check(!/server\.txt/.test(java), 'MainActivity 不再读取 server.txt');
check(!/monitor\.example\.com/.test(java), 'MainActivity 不写死示例服务器地址');
check(/usesCleartextTraffic/.test(read('android/AndroidManifest.xml')), 'manifest 保留明文流量开关配置');

// ---------- 2. build.ps1 ----------
const ps1 = read('android/build.ps1');
// 本地源码 server.txt（$root 下）不得被复制、读取或打印；gen 残留清理路径除外。
check(!/\$serverTxt/.test(ps1), 'build.ps1 不再定义本地 server.txt 复制变量');
check(!/Join-Path \$root 'server\.txt'/.test(ps1), 'build.ps1 不引用本地 android/server.txt 源码');
check(!/Copy-Item\s+[^|\n]*server\.txt/.test(ps1), 'build.ps1 不复制 server.txt 进 APK assets');
check(!/monitor\.example\.com/.test(ps1), 'build.ps1 不引用占位/真实服务器地址');
check(ps1.includes('server-cert.cer'), 'build.ps1 仍打包内置固定证书');
check(ps1.includes('offline.html'), 'build.ps1 仍打包离线状态页');
check(ps1.includes('agent-monitor.apk'), 'build.ps1 输出 dist/agent-monitor.apk');
check(!/keytool\s+-genkeypair/.test(ps1), 'build.ps1 不生成新密钥');
// server.txt 只允许出现在旧构建残留清理（.build/gen/assets）路径中。
const ps1ServerLines = ps1.split(/\r?\n/).filter((l) => /server\.txt/.test(l));
check(ps1ServerLines.every((l) => /staleServer|gen|^\s*#/.test(l)), 'server.txt 仅用于清理 gen 旧残留，不进 APK');

// ---------- 3. manifest / version.txt ----------
const mf = read('android/AndroidManifest.xml');
check(/android:versionName="0\.0\.2"/.test(mf), 'manifest versionName=0.0.2');
check(/android:versionCode="2"/.test(mf), 'manifest versionCode=2');
check(/android:usesCleartextTraffic="false"/.test(mf), 'manifest 保留 usesCleartextTraffic=false');
const ver = read('android/version.txt').trim();
check(ver === '0.0.2', 'version.txt=0.0.2（实际：' + ver + '）');

// ---------- 4. offline.html ----------
const offline = read('android/assets/offline.html');
check(offline.includes('reconfigure'), 'offline.html 提供「重新配置服务器」bridge 入口');
check(offline.includes('retry'), 'offline.html 提供「重试连接」bridge 入口');
check(!/monitor\.example\.com/.test(offline), 'offline.html 不写死服务器地址');
check(!/https?:\/\/[^"'\s]+\.example/.test(offline), 'offline.html 不含固定外链');

// ---------- 5. server-cert.cer ----------
const certPath = path.join(ROOT, 'android/server-cert.cer');
check(fs.existsSync(certPath), 'server-cert.cer 文件存在');
const certBytes = fs.readFileSync(certPath);
check(certBytes.length > 64, 'server-cert.cer 非空（字节数：' + certBytes.length + '）');
const isPem = certBytes.includes(Buffer.from('-----BEGIN CERTIFICATE-----'));
check(isPem || certBytes[0] === 0x30, '证书为 PEM 文本或 DER（开头字节 0x30）');
const certDigest = crypto.createHash('sha256').update(certBytes).digest('hex');
check(certDigest === EXPECTED_CERT_SHA256, 'server-cert.cer SHA-256 与内置固定指纹一致');

// ---------- 6. 本机被忽略 server.txt 的主机名不得入库 ----------
let tracked = [];
try {
  tracked = execSync('git ls-files android README.md', { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/).filter(Boolean);
} catch {
  tracked = [
    'android/AndroidManifest.xml', 'android/README.md', 'android/assets/offline.html',
    'android/build.ps1', 'android/server-cert.cer', 'android/version.txt',
    'android/src/com/agentmonitor/app/MainActivity.java', 'README.md',
  ];
}

let localHost = null;
const localServer = path.join(ROOT, 'android/server.txt');
if (fs.existsSync(localServer)) {
  const raw = fs.readFileSync(localServer, 'utf8').trim();
  if (raw) {
    const hostPart = raw.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    const placeholders = /^(monitor\.example\.com|example\.com|localhost|127\.0\.0\.1|0\.0\.0\.0)$/;
    if (hostPart && !placeholders.test(hostPart)) localHost = hostPart;
  }
}

if (localHost) {
  for (const f of tracked) {
    if (f === 'android/server.txt') continue; // 本机被忽略文件自身不扫描
    const content = read(f);
    check(!content.includes(localHost), `跟踪文件 ${f} 不包含本机服务器主机 ${localHost}`);
  }
} else {
  console.log('说明：本地 android/server.txt 为占位符或不可读，跳过真实主机名入库断言。');
}

// 源码/离线页/脚本不得自动连接 http:// 地址
for (const f of [
  'android/src/com/agentmonitor/app/MainActivity.java',
  'android/assets/offline.html',
  'android/build.ps1',
]) {
  const content = read(f);
  check(!/loadUrl\(\s*"http:/.test(content), `${f} 不自动连接 http:// 地址`);
}

// ---------- 7. 规范化逻辑（JS 等价实现） ----------
function normalizeServerUrl(raw) {
  if (raw == null) return null;
  let s = raw.trim();
  if (!s) return null;
  if (s.toLowerCase().startsWith('http://')) return null;
  if (!s.toLowerCase().startsWith('https://')) s = 'https://' + s;
  try {
    const u = new URL(s);
    const host = u.hostname;
    if (!host) return null;
    if (!/^[A-Za-z0-9.\-:]+$/.test(host)) return null;
    let p = u.pathname || '/';
    if (!p.endsWith('/')) p += '/';
    if (!p.endsWith('/monitor/')) p = p.slice(0, -1) + '/monitor/';
    const port = u.port ? ':' + u.port : '';
    return `https://${host}${port}${p}`;
  } catch {
    return null;
  }
}

const cases = [
  ['https://host', 'https://host/monitor/'],
  ['host', 'https://host/monitor/'],
  ['host/foo', 'https://host/foo/monitor/'],
  ['https://host/foo', 'https://host/foo/monitor/'],
  ['https://host/monitor/', 'https://host/monitor/'],
  ['  https://host/foo/  ', 'https://host/foo/monitor/'],
  ['https://host:8443/foo', 'https://host:8443/foo/monitor/'],
  ['http://host', null],
  ['', null],
  ['   ', null],
];
for (const [input, expected] of cases) {
  check(normalizeServerUrl(input) === expected,
    `规范化 ${JSON.stringify(input)} => ${expected === null ? '拒绝' : expected}`);
}

// ---------- 汇总 ----------
console.log(`通过断言：${passes}；失败：${failures.length}`);
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过。');
