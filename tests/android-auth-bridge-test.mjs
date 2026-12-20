#!/usr/bin/env node
/**
 * Android App 优先授权 bridge 与回调闭环静态自检。
 * 运行：node tests/android-auth-bridge-test.mjs
 * 退出码：0 全部通过；1 存在失败断言。
 *
 * 覆盖契约 2.2 / 2.4：
 * - AndroidHost.beginUnifiedAuth(webUrl, deepLink)：@JavascriptInterface 返回 boolean；
 *   仅接受 authcenter://authorize?...（scheme/host 精确、大小写不敏感）；
 *   未安装/解析失败/异常返回 false，不抛异常、不记录 token；保留 reconfigure()/retry()；
 * - Manifest：agentmonitor://auth/callback 的 VIEW intent-filter（DEFAULT+BROWSABLE），
 *   exported=true、singleTask，版本号不动；
 * - WebView：双重载 shouldOverrideUrlLoading 命中回调不加载、注入
 *   window.__agentMonitorOnNativeAuthCallback(<JSON 转义 URL>)；
 * - onNewIntent 回传 data；onCreate 自带 data / 页面未加载完成时经 pendingAuthCallbackUrl
 *   在 onPageFinished 后投递，投递后清空；非回调 URL 不拦截。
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
const manifest = read('android/AndroidManifest.xml');
const offline = read('android/assets/offline.html');

// ---------- 1. beginUnifiedAuth bridge ----------
check(/@JavascriptInterface\s*\n\s*public boolean beginUnifiedAuth\(String\s+webUrl,\s+String\s+deepLink\)/.test(java),
  'beginUnifiedAuth 为 @JavascriptInterface，签名 (webUrl, deepLink) 返回 boolean');
check(/equalsIgnoreCase\("authcenter"\)/.test(java), 'bridge 校验 scheme=authcenter（大小写不敏感）');
check(/equalsIgnoreCase\("authorize"\)/.test(java), 'bridge 校验 host=authorize（大小写不敏感）');
check(/ActivityNotFoundException/.test(java), 'bridge 捕获 ActivityNotFoundException 返回 false');
check(/SecurityException/.test(java), 'bridge 捕获 SecurityException 返回 false');
check(/catch \(Exception e\)\s*\{\s*return false;/.test(java), 'bridge 兜底捕获 Exception 返回 false，不抛异常');
check(/Intent\.ACTION_VIEW/.test(java), 'bridge 用 ACTION_VIEW 拉起统一账号 App');
check(/addCategory\(Intent\.CATEGORY_BROWSABLE\)/.test(java), 'bridge 深链 Intent 带 BROWSABLE 类别');
check(java.includes('reconfigure()') && java.includes('retry()'), 'bridge 保留 reconfigure()/retry()');

// 未安装/解析失败不向日志写 code/token；源码不应出现 Log.* 记录。
check(!/\bLog\.(d|i|w|e|v|println)/.test(java), 'MainActivity 不通过 Log.* 记录回调参数/token');

// ---------- 2. Manifest intent-filter ----------
check(/android:name="android\.intent\.action\.VIEW"/.test(manifest), 'manifest 含 VIEW action');
check(/android:name="android\.intent\.category\.DEFAULT"/.test(manifest), 'intent-filter 含 DEFAULT 类别');
check(/android:name="android\.intent\.category\.BROWSABLE"/.test(manifest), 'intent-filter 含 BROWSABLE 类别');
check(/android:scheme="agentmonitor"/.test(manifest), 'intent-filter data scheme=agentmonitor');
check(/android:host="auth"/.test(manifest), 'intent-filter data host=auth');
check(/android:path="\/callback"/.test(manifest), 'intent-filter data path=/callback');
check(/android:exported="true"/.test(manifest), 'MainActivity 保持 exported=true');
check(/android:launchMode="singleTask"/.test(manifest), 'MainActivity 保持 singleTask');
check(/android:versionName="0\.0\.3"/.test(manifest), 'manifest 版本号未改动（0.0.3）');
check(/android:versionCode="3"/.test(manifest), 'manifest versionCode 未改动（3）');

// ---------- 3. WebView 回调拦截与注入 ----------
check(/boolean shouldOverrideUrlLoading\(WebView\s+view,\s+WebResourceRequest\s+request\)/.test(java),
  '存在 shouldOverrideUrlLoading(WebView, WebResourceRequest) 重载');
check(/boolean shouldOverrideUrlLoading\(WebView\s+view,\s+String\s+url\)/.test(java),
  '存在 legacy shouldOverrideUrlLoading(WebView, String) 重载');
check(/isAuthCallbackUrl\(/.test(java), '回调 URL 统一经 isAuthCallbackUrl 判定');
check(/AUTH_CALLBACK_SCHEME = "agentmonitor"/.test(java), '回调判定 scheme 常量值=agentmonitor');
check(/AUTH_CALLBACK_HOST = "auth"/.test(java), '回调判定 host 常量值=auth');
check(/AUTH_CALLBACK_PATH = "\/callback"/.test(java), '回调判定 path 常量值=/callback');
check(/equalsIgnoreCase\(AUTH_CALLBACK_SCHEME\)/.test(java), '回调判定 scheme 大小写不敏感');
check(/equalsIgnoreCase\(AUTH_CALLBACK_HOST\)/.test(java), '回调判定 host 大小写不敏感');
check(/equalsIgnoreCase\(AUTH_CALLBACK_PATH\)/.test(java), '回调判定 path 大小写不敏感');
check(/dispatchAuthCallback\(/.test(java), '命中回调后走 dispatchAuthCallback 注入');
check(/evaluateJavascript\(/.test(java), '注入使用 WebView evaluateJavascript');
check(/__agentMonitorOnNativeAuthCallback/.test(java), '注入全局函数 __agentMonitorOnNativeAuthCallback');
check(/JSONObject\.quote\(url\)/.test(java), '回调 URL 经 JSONObject.quote 安全 JSON 转义');

// 拦截后不加载该 URL：两个重载命中分支均 return true。
const overrideBlocks = java.match(/shouldOverrideUrlLoading[\s\S]*?\n\s*\}/g) || [];
check(overrideBlocks.length >= 2, '两个 shouldOverrideUrlLoading 重载均已实现');
for (const block of overrideBlocks) {
  if (/WebResourceRequest|String url/.test(block)) {
    check(/return true;/.test(block), '回调命中分支 return true（不加载该 URL）');
  }
}

// ---------- 4. onNewIntent / onCreate / pending 投递 ----------
check(/protected void onNewIntent\(Intent intent\)/.test(java), '重写 onNewIntent(Intent)');
check(/super\.onNewIntent\(intent\)/.test(java), 'onNewIntent 先 super.onNewIntent(intent)');
check(/setIntent\(intent\)/.test(java), 'onNewIntent 调用 setIntent(intent)');
check(/handleAuthCallbackIntent\(getIntent\(\)\)/.test(java), 'onCreate 处理自带 data（getIntent）');
check(/private String pendingAuthCallbackUrl;/.test(java), '存在 pendingAuthCallbackUrl 暂存字段');
check(/flushPendingAuthCallback\(\)/.test(java), '存在 pending 回调投递逻辑 flushPendingAuthCallback');
check(/pendingAuthCallbackUrl = null;/.test(java), '投递后清空 pendingAuthCallbackUrl，避免重复');
check(/onPageFinished\(WebView view, String url\)/.test(java), 'WebViewClient 重写 onPageFinished');
// flushPendingAuthCallback 在 onPageFinished 内被调用
const onPageFinishedBlock = (java.match(/onPageFinished\(WebView view, String url\)\s*\{[\s\S]*?\n\s*\}/) || [])[0] || '';
check(onPageFinishedBlock.includes('flushPendingAuthCallback()'),
  'onPageFinished 后投递暂存的授权回调');
check(/intent\.getData\(\)/.test(java), '回调闭环读取 intent.getData()');

// 非回调 URL 不拦截：判定函数对 scheme/host/path 任一不符即返回 false。
check(/scheme == null \|\| host == null \|\| path == null/.test(java), '判定缺失 scheme/host/path 时拒绝（不误拦截）');

// ---------- 5. 离线页 bridge 钩子保留 ----------
check(offline.includes('btn-refresh') && offline.includes('retry'), '离线页保留 #btn-refresh → retry()');
check(offline.includes('btn-config') && offline.includes('reconfigure'), '离线页保留 #btn-config → reconfigure()');
check(!/退出登录/.test(offline), '离线页不出现「退出登录」假按钮');

// ---------- 汇总 ----------
console.log(`通过断言：${passes}；失败：${failures.length}`);
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过。');
