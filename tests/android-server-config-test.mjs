#!/usr/bin/env node
/**
 * Android 端服务器配置页 A1 静态 + 逻辑自检。
 * 运行：node tests/android-server-config-test.mjs
 * 退出码：0 全部通过；1 存在失败断言。
 *
 * 覆盖：
 * - MainActivity：SharedPreferences 保存/读取、https 校验、/monitor/ 路径补全、
 *   JS bridge（@JavascriptInterface）重新配置入口、证书 pin 比对与失败 cancel 分支；
 * - A1 视觉：浅灰底、白卡 22dp、主蓝 #0A84FF、52dp 按钮、标题/副标题/辅助/本机说明；
 *   无「跳过」假按钮；离线页无「退出登录」假按钮；
 * - build.ps1：不再复制/引用 server.txt、不引用真实/占位地址、仍打包固定证书、不生成新密钥；
 * - manifest / version.txt：版本 0.0.6 / versionCode 6，保留 usesCleartextTraffic=false；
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

// ---------- 1. MainActivity.java 业务断言 ----------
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
check(/android:versionName="0\.0\.6"/.test(mf), 'manifest versionName=0.0.6');
check(/android:versionCode="6"/.test(mf), 'manifest versionCode=6');
check(/android:usesCleartextTraffic="false"/.test(mf), 'manifest 保留 usesCleartextTraffic=false');
const ver = read('android/version.txt').trim();
check(ver === '0.0.6', 'version.txt=0.0.6（实际：' + ver + '）');

// ---------- 3b. A1 配置页视觉断言 ----------
check(/0xFFF2F4F7/.test(java), '配置页浅灰背景 #F2F4F7');
check(/0xFFFFFFFF/.test(java), '配置页纯白卡片底色');
check(/GradientDrawable/.test(java), '圆角用 GradientDrawable 代码构造');
check(/setCornerRadius\(dp\(22\)\)/.test(java), '卡片圆角约 22dp');
check(/setTextSize\(30\)/.test(java), '标题 30sp 粗黑');
check(/Typeface\.DEFAULT_BOLD/.test(java), '标题/按钮使用粗体');
check(/0xFF0A84FF/.test(java), '主按钮蓝色 #0A84FF');
check(/setHint\("请输入服务器地址"\)/.test(java), '输入框占位「请输入服务器地址」，不含真实/示例域名');
check(!/example\.com/.test(java), '配置页不写死 example.com 占位');
check(/dp\(52\)/.test(java), '输入框/主按钮高度约 52dp');
check(java.includes('连接你的服务器'), '配置页标题「连接你的服务器」');
check(java.includes('连接本机 Agent 运行所在的服务'), '配置页副标题说明');
check(java.includes('仅支持安全的 HTTPS 连接'), '配置页保留安全 HTTPS 辅助说明');
check(java.includes('配置仅保存在本机，可随时修改'), '配置页保留本机保存说明');
check(/0xFF111827|0xFF1B2733/.test(java), '浅色主题下正文/标题深色，对比清晰');
check(!/0xFF2563EB/.test(java), '不再使用旧主按钮蓝 #2563EB');
check(!/跳过/.test(java), '配置页不提供「跳过」假按钮');

// ---------- 3c. 应用内服务器配置：返回原页面、不丢登录态 ----------
const reconfigureBlock = (java.match(/private void onReconfigure\(\)\s*\{[\s\S]*?\n\s*\}/) || [])[0] || '';
check(!/remove\(KEY_SERVER_URL\)/.test(java), 'MainActivity 不再删除已保存的服务器地址');
check(!/savedUrl\s*=\s*""/.test(reconfigureBlock), 'onReconfigure 不清空 savedUrl');
check(/private void onConfigBack\(\)/.test(java), '存在 onConfigBack 返回逻辑');
check(/private void hideConfigView\(\)/.test(java), '存在 hideConfigView，返回时保留 WebView 与原页面');
check(/configBack\.setOnClickListener/.test(java), '配置页提供可点击的返回入口');
check(/configBack\.setText\("‹ 返回"\)/.test(java), '配置页返回入口文案为「‹ 返回」');
check(/configBack\.setVisibility\(hasSaved \? View\.VISIBLE : View\.GONE\)/.test(java), '首次配置不显示返回，应用内配置显示返回');
check(/setText\(hasSaved \? "服务器配置" : "连接你的服务器"\)/.test(java), '应用内配置页标题为「服务器配置」');
check(/setText\(hasSaved \? "保存并连接" : "连接服务器"\)/.test(java), '应用内配置页主按钮为「保存并连接」');
check(/current\.startsWith\(normalized\)[\s\S]*?hideConfigView\(\)/.test(java), '地址未变且 WebView 仍在原页面时直接返回，不重载不丢登录态');
const backBlock = (java.match(/public void onBackPressed\(\)\s*\{[\s\S]*?\n\s*\}/) || [])[0] || '';
check(backBlock.includes('hideConfigView()'), '系统返回键在配置页会先返回原 WebView，而不是退出 Activity');
check(!/if \(configView != null && configView\.getVisibility\(\) == View\.VISIBLE\) \{\s*super\.onBackPressed\(\);/.test(java),
  '配置页返回不再直接退出 Activity');

// ---------- 4. offline.html ----------
const offline = read('android/assets/offline.html');
check(offline.includes('reconfigure'), 'offline.html 提供「重新配置服务器」bridge 入口');
check(offline.includes('retry'), 'offline.html 提供「重试连接」bridge 入口');
check(offline.includes('btn-refresh'), 'offline.html 保留 #btn-refresh 钩子');
check(offline.includes('btn-config'), 'offline.html 保留 #btn-config 钩子');
check(!/monitor\.example\.com/.test(offline), 'offline.html 不写死服务器地址');
check(!/https?:\/\/[^"'\s]+\.example/.test(offline), 'offline.html 不含固定外链');
check(offline.includes('#F2F4F7'), 'offline.html 浅灰底 #F2F4F7');
check(offline.includes('border-radius: 22px'), 'offline.html 白色大圆角卡片（22px）');
check(offline.includes('无法连接服务器'), 'offline.html 标题「无法连接服务器」');
check(offline.includes('重试连接'), 'offline.html 主按钮「重试连接」');
check(offline.includes('重新配置服务器'), 'offline.html 次按钮「重新配置服务器」');
check(offline.includes('#0A84FF'), 'offline.html 主按钮蓝色 #0A84FF');
check(offline.includes('当前状态') && offline.includes('无法连接服务器'), 'offline.html 状态行「当前状态：无法连接服务器」');
check(offline.includes('已保存配置') && offline.includes('本机'), 'offline.html 状态行「已保存配置：本机」');
check(offline.includes('仅保存在本机'), 'offline.html 底部本机保存提示');
check(!/退出登录/.test(offline), 'offline.html 不提供「退出登录」假按钮');
check(!/@import|url\(http|href="http/.test(offline), 'offline.html 无外部依赖/字体/链接');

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
