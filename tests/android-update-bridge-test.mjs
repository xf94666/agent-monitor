#!/usr/bin/env node
/**
 * Android 更新桥接与 mobile.html 集成契约静态自检（契约第 5 节）。
 * 运行：node tests/android-update-bridge-test.mjs
 * 退出码：0 全部通过；1 存在失败断言。
 *
 * 覆盖：
 * - MainActivity.java：KEY_AUTO_UPDATE="auto_update"；setAutoUpdate(boolean)
 *   写 prefs 并返回；isAutoUpdateEnabled() 默认 true；checkUpdate() 经
 *   runOnUiThread 调 performUpdateCheck()；performUpdateCheck 读取当前版本
 *   （PackageManager 回退 0.0.5）、fetchLatestVersion() 扩展点默认 null、
 *   compareVersions 比较、Toast 反馈非静默；dispatchUpdateCheckResult 用
 *   evaluateJavascript 注入 window.__agentMonitorOnUpdateCheck，payload 含
 *   status/available/currentVersion/latestVersion/message 并 JSONObject.quote 转义；
 *   static int compareVersions(String, String) 存在；无 Log.*；不写死真实域名/外链。
 * - compareVersions 规则：Java 源码模式断言 + 测试内镜像用例（0.0.10 > 0.0.5、
 *   相同、缺段按 0、非法/null 按 0、返回 -1/0/1）。
 * - mobile.html：__agentMonitorOnUpdateCheck；AndroidHost.checkUpdate /
 *   setAutoUpdate / isAutoUpdateEnabled / reconfigure；无 bridge 提示文案
 *   （服务器配置提示、网页版检查更新提示）；#updateStatus、#appToast 存在。
 * 不调用真实 Android 运行环境。
 */
import fs from 'node:fs';
import path from 'node:path';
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

const java = read('android/src/com/agentmonitor/app/MainActivity.java');
const mobile = read('mobile.html');

// 从源码中按花括号配对抽取方法体（跳过字符串字面量，避免匿名内部类/嵌套括号截断）。
function methodBlock(source, sigRe) {
  const m = source.match(sigRe);
  if (!m) return '';
  const start = m.index + m[0].length;
  let depth = 1; // 方法自身的开括号已被 sigRe 消耗
  let inStr = false;
  let i = start;
  for (; i < source.length; i++) {
    const c = source[i];
    if (inStr) {
      if (c === '\\') { i += 1; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return source.slice(start, i + 1);
}

// ---------- 1. MainActivity.java：自动更新开关 bridge ----------
check(/KEY_AUTO_UPDATE\s*=\s*"auto_update"/.test(java),
  '存在常量 KEY_AUTO_UPDATE = "auto_update"');

const setBlock = methodBlock(java, /@JavascriptInterface\s*\n\s*public boolean setAutoUpdate\(boolean\s+enabled\)\s*\{/);
check(/@JavascriptInterface\s*\n\s*public boolean setAutoUpdate\(boolean\s+enabled\)/.test(java),
  'setAutoUpdate 为 @JavascriptInterface，签名 (boolean enabled) 返回 boolean');
check(/prefs\(\)\.edit\(\)\.putBoolean\(KEY_AUTO_UPDATE,\s+enabled\)\.apply\(\)/.test(setBlock),
  'setAutoUpdate 写 prefs().edit().putBoolean(KEY_AUTO_UPDATE, enabled).apply()');
check(/return\s+enabled;/.test(setBlock), 'setAutoUpdate 回传入参 enabled');

const getBlock = methodBlock(java, /@JavascriptInterface\s*\n\s*public boolean isAutoUpdateEnabled\(\)\s*\{/);
check(/@JavascriptInterface\s*\n\s*public boolean isAutoUpdateEnabled\(\)/.test(java),
  'isAutoUpdateEnabled 为 @JavascriptInterface，无参返回 boolean');
check(/prefs\(\)\.getBoolean\(KEY_AUTO_UPDATE,\s*true\)/.test(getBlock),
  'isAutoUpdateEnabled 读取 prefs，缺省默认 true');

// ---------- 2. checkUpdate → performUpdateCheck ----------
const checkBlock = methodBlock(java, /@JavascriptInterface\s*\n\s*public void checkUpdate\(\)\s*\{/);
check(/@JavascriptInterface\s*\n\s*public void checkUpdate\(\)/.test(java),
  'checkUpdate 为 @JavascriptInterface，无参 void');
check(/runOnUiThread\(\s*new Runnable\(\)/.test(checkBlock),
  'checkUpdate 经 runOnUiThread 切回 UI 线程');
check(/performUpdateCheck\(\)/.test(checkBlock), 'checkUpdate 调用 performUpdateCheck()');

// performUpdateCheck：当前版本读取 + PackageManager 回退 0.0.5
check(/getPackageInfo\(getPackageName\(\),\s*0\)/.test(java),
  '读取版本使用 PackageManager getPackageInfo(getPackageName(), 0)');
check(/versionName/.test(java), '从 packageInfo 取 versionName');
check(/"0\.0\.5"/.test(java), '版本读取异常/空时回退 "0.0.5"');

// fetchLatestVersion：预留远端更新源接入点，默认返回 null，不写死域名
check(/private String fetchLatestVersion\(\)/.test(java), '存在 fetchLatestVersion() 扩展点方法');
const fetchBlock = methodBlock(java, /private String fetchLatestVersion\(\)\s*\{/);
check(/return\s+null;/.test(fetchBlock), 'fetchLatestVersion() 默认返回 null（预留接入点）');

// compareVersions 参与 available 判定
check(/compareVersions\(latest,\s*currentVersion\)\s*>\s*0/.test(java),
  'available = latest != null 且 compareVersions(latest, currentVersion) > 0');

// Toast 反馈非静默
check(/Toast\.makeText\(this,\s*message,\s*Toast\.LENGTH_SHORT\)\.show\(\)/.test(java),
  'performUpdateCheck 用 Toast.makeText 反馈结果（非静默）');

// ---------- 3. dispatchUpdateCheckResult：JS 回调注入 ----------
const dispatchBlock = methodBlock(java, /private void dispatchUpdateCheckResult\([\s\S]*?\)\s*\{/);
check(/private void dispatchUpdateCheckResult\(String\s+status,\s+String\s+currentVersion,\s*\n\s*String\s+latestVersion,\s+String\s+message,\s+boolean\s+available\)/.test(java),
  '存在 dispatchUpdateCheckResult(status, currentVersion, latestVersion, message, available)');
check(/evaluateJavascript\(/.test(dispatchBlock), '回调注入使用 evaluateJavascript');
check(/window\.__agentMonitorOnUpdateCheck/.test(dispatchBlock),
  '注入全局函数 window.__agentMonitorOnUpdateCheck');
for (const field of ['status', 'available', 'currentVersion', 'latestVersion', 'message']) {
  check(new RegExp(`${field}\\s*[\\\\"]*:\\s*[\\\\"]*`).test(dispatchBlock), `payload 含字段 ${field}`);
}
check(/JSONObject\.quote\([^)]*\)/.test(dispatchBlock),
  '回调字符串经 JSONObject.quote(...) 安全 JSON 转义');
check(/catch \(Exception/.test(dispatchBlock), '回调注入捕获 Exception，不抛到 WebView');

// ---------- 4. compareVersions 静态签名 + 镜像用例 ----------
check(/static int compareVersions\(String\s+a,\s+String\s+b\)/.test(java),
  '存在 static int compareVersions(String a, String b)');
check(/split\(/.test(java) && /versionSegment\(/.test(java),
  'compareVersions 按 "." 分段、逐段解析为数字（缺段/非法按 0）');

function compareVersions(a, b) {
  const parse = (v) => {
    if (v == null) return [0];
    return String(v).split('.').map((seg) => {
      const n = Number.parseInt(String(seg).trim(), 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
  };
  const A = parse(a);
  const B = parse(b);
  const len = Math.max(A.length, B.length);
  for (let i = 0; i < len; i++) {
    const x = A[i] || 0;
    const y = B[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

const cases = [
  ['0.0.10', '0.0.5', 1, '0.0.10 > 0.0.5（缺段/位数不影响）'],
  ['0.0.5', '0.0.10', -1, '0.0.5 < 0.0.10'],
  ['1.2.3', '1.2.3', 0, '相同版本返回 0'],
  ['1.2', '1.2.0', 0, '缺段按 0 处理'],
  ['1.0', '2.0.0', -1, '主版本低返回 -1'],
  ['null', '0.0.0', 0, 'null 按 0 处理'],
  ['0.0.0', 'null', 0, 'null 按 0 处理'],
  ['x.y', '0.0.0', 0, '非法段按 0 处理'],
];
for (const [a, b, expected, label] of cases) {
  const av = a === 'null' ? null : a;
  const bv = b === 'null' ? null : b;
  check(compareVersions(av, bv) === expected, `compareVersions：${label}`);
}

// ---------- 5. 约束：无 Log.*、无写死真实域名/外链 ----------
check(!/\bLog\.(d|i|w|e|v|println)/.test(java), 'MainActivity 不通过 Log.* 记录更新检查过程');
check(!/https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(java), 'MainActivity 不写死真实域名/外链');
check(!/loadUrl\(\s*"https?:/.test(java), 'MainActivity 不自动连接硬编码外部地址');

// ---------- 6. mobile.html 集成断言 ----------
check(mobile.includes('__agentMonitorOnUpdateCheck'),
  'mobile.html 注册 window.__agentMonitorOnUpdateCheck 回调');
check(/AndroidHost|h\./.test(mobile) && /checkUpdate/.test(mobile),
  'mobile.html 经 AndroidHost.checkUpdate 触发检查更新');
check(/setAutoUpdate/.test(mobile), 'mobile.html 调用 AndroidHost.setAutoUpdate');
check(/isAutoUpdateEnabled/.test(mobile), 'mobile.html 读取 AndroidHost.isAutoUpdateEnabled');
check(/reconfigure/.test(mobile), 'mobile.html 保留 AndroidHost.reconfigure 配置入口');

// 无 bridge 提示文案：服务器配置 + 网页版检查更新（不静默、不跳页）
check(mobile.includes('请在 Android App 的「服务器配置」中管理服务器'),
  '无 bridge 时服务器配置走 toast 提示「请在 Android App 的「服务器配置」中管理服务器」');
check(mobile.includes('当前为网页版，请在 Android App 中检查更新'),
  '无 bridge 时检查更新提示「当前为网页版，请在 Android App 中检查更新」（不静默）');

// 服务器配置无 bridge 分支不得跳登录页/清 token
const openConfigBlock = methodBlock(mobile, /function openServerConfig\(\)\s*\{/);
check(openConfigBlock && !/showLogin\(/.test(openConfigBlock),
  'openServerConfig 无 bridge 分支不调用 showLogin（不跳登录页）');

// 提示与状态元素
check(/id="updateStatus"/.test(mobile), 'mobile.html 存在 #updateStatus 状态元素');
check(/id="appToast"/.test(mobile), 'mobile.html 存在 #appToast 全局 toast 元素');
check(/function showToast\(/.test(mobile), 'mobile.html 提供 showToast(msg, ms) 全局提示函数');

// ---------- 汇总 ----------
console.log(`通过断言：${passes}；失败：${failures.length}`);
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过。');
