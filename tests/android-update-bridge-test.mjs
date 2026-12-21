#!/usr/bin/env node
/**
 * Android 真实自动更新链路 + WebView 桥接 + mobile.html 集成自检。
 * 运行：node tests/android-update-bridge-test.mjs
 * 退出码：0 全部通过；1 存在失败断言。
 *
 * 覆盖：
 * 1. UpdateLogic 运行时用例：调用本机 javac/java 编译并执行
 *    android/src/com/agentmonitor/app/UpdateLogic.java，验证版本比较、tag 规范化、
 *    GitHub Releases JSON 解析（含转义/噪声/缺附件/非法地址）、下载地址白名单、
 *    检查决策（手动/自动、自动更新开关、最新/有更新/错误）与 6 小时自动检查节流。
 * 2. 实现审计（auditUpdateImplementation）：fetchLatestRelease 必须真实联网解析
 *    GitHub Releases latest，禁止 return null 占位；检查后台线程、自动检查调度、
 *    DownloadManager 下载与轮询、安装器 Intent、未知应用安装权限、Manifest 权限、
 *    HTTPS/域名白名单与无 Log.*。
 * 3. 防占位自测：对源码做人为退化（fetchLatestRelease 改回 return null、移除
 *    DownloadManager、移除安装权限引导、移除 Manifest 权限、移除启动自动检查），
 *    auditUpdateImplementation 必须报错，证明测试能识别“功能未实现却通过测试”。
 * 4. MainActivity 既有更新桥接契约：KEY_AUTO_UPDATE、setAutoUpdate、
 *    isAutoUpdateEnabled 默认 true、checkUpdate 切主线程、dispatchUpdateCheckResult
 *    注入 window.__agentMonitorOnUpdateCheck 并按 JSONObject.quote 转义。
 * 5. mobile.html：更新回调、自动更新开关、无 bridge 提示、检查超时 ≥ 15 秒等集成断言。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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

const java = read('android/src/com/agentmonitor/app/MainActivity.java');
const logicJava = read('android/src/com/agentmonitor/app/UpdateLogic.java');
const manifest = read('android/AndroidManifest.xml');
const mobile = read('mobile.html');

// ============================================================
// 1. UpdateLogic 运行时用例（真实 javac + java）
// ============================================================
function findTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = [];
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', exe));
  candidates.push(exe);
  for (const c of candidates) {
    const r = spawnSync(c, ['-version'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return null;
}

function runUpdateLogicRuntimeChecks() {
  const javac = findTool('javac');
  const javaBin = findTool('java');
  if (!javac || !javaBin) {
    check(false, '运行时逻辑测试需要本机 javac/java（JDK）');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-update-logic-'));
  const harnessPath = path.join(tmpDir, 'UpdateLogicHarness.java');
  const harness = `import com.agentmonitor.app.UpdateLogic;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.PrintStream;

public class UpdateLogicHarness {
    private static PrintStream out;
    private static int pass = 0;
    private static int fail = 0;

    private static void ok(String name, boolean cond, String detail) {
        if (cond) {
            pass++;
            out.println("PASS|" + name);
        } else {
            fail++;
            out.println("FAIL|" + name + "|" + detail);
        }
    }

    private static void eq(String name, Object actual, Object expected) {
        boolean same = actual == null ? expected == null : actual.equals(expected);
        ok(name, same, "expected=" + expected + " actual=" + actual);
    }

    private static String json(String tag, String assetName, String assetUrl) {
        return "{\\n"
            + "  \\"url\\": \\"https://api.github.com/repos/xf94666/agent-monitor/releases/1\\",\\n"
            + "  \\"author\\": {\\"login\\": \\"x\\", \\"id\\": 1, \\"meta\\": [1, true, null, {\\"k\\": \\"v\\"}]},\\n"
            + "  \\"tag_name\\": \\"" + tag + "\\",\\n"
            + "  \\"name\\": \\"noise \\\\\\"assets\\\\\\" \\\\\\"tag_name\\\\\\" \\\\\\"v9.9.9\\\\\\"\\",\\n"
            + "  \\"body\\": \\"line1\\\\nline2 \\\\\\"browser_download_url\\\\\\"\\",\\n"
            + "  \\"assets\\": [\\n"
            + "    {\\"name\\": \\"notes.txt\\", \\"browser_download_url\\": \\"https://github.com/xf94666/agent-monitor/releases/download/" + tag + "/notes.txt\\", \\"size\\": 1},\\n"
            + "    {\\"browser_download_url\\": \\"" + assetUrl + "\\", \\"size\\": 12345, \\"name\\": \\"" + assetName + "\\", \\"content_type\\": \\"application/vnd.android.package-archive\\"}\\n"
            + "  ]\\n"
            + "}";
    }

    public static void main(String[] args) throws Exception {
        out = new PrintStream(new FileOutputStream(FileDescriptor.out), true, "UTF-8");

        // 版本规范化与比较
        eq("normalize-v", UpdateLogic.normalizeVersion("v0.0.5"), "0.0.5");
        eq("normalize-spaces", UpdateLogic.normalizeVersion("  V1.2.3  "), "1.2.3");
        eq("normalize-empty", UpdateLogic.normalizeVersion("v"), null);
        eq("normalize-blank", UpdateLogic.normalizeVersion("  "), null);
        eq("normalize-null", UpdateLogic.normalizeVersion(null), null);
        eq("normalize-word", UpdateLogic.normalizeVersion("release"), null);

        ok("compare-10-gt-5", UpdateLogic.compareVersions("0.0.10", "0.0.5") == 1, "0.0.10 vs 0.0.5");
        ok("compare-tag-5-lt-10", UpdateLogic.compareVersions("v0.0.5", "0.0.10") == -1, "v0.0.5 vs 0.0.10");
        ok("compare-same", UpdateLogic.compareVersions("1.2.3", "1.2.3") == 0, "1.2.3");
        ok("compare-missing-seg", UpdateLogic.compareVersions("1.2", "1.2.0") == 0, "1.2 vs 1.2.0");
        ok("compare-major", UpdateLogic.compareVersions("1.0", "2.0.0") == -1, "1.0 vs 2.0.0");
        ok("compare-null-left", UpdateLogic.compareVersions(null, "0.0.0") == 0, "null vs 0.0.0");
        ok("compare-null-right", UpdateLogic.compareVersions("0.0.0", null) == 0, "0.0.0 vs null");
        ok("compare-invalid", UpdateLogic.compareVersions("x.y", "0.0.0") == 0, "x.y vs 0.0.0");

        ok("isNewer-true", UpdateLogic.isNewer("v0.0.6", "0.0.5"), "v0.0.6 > 0.0.5");
        ok("isNewer-same", !UpdateLogic.isNewer("0.0.5", "v0.0.5"), "same");
        ok("isNewer-older", !UpdateLogic.isNewer("0.0.4", "0.0.5"), "older");
        ok("isNewer-bad", !UpdateLogic.isNewer("bad", "0.0.5"), "bad latest");
        ok("isNewer-null-current", !UpdateLogic.isNewer("0.0.5", null), "null current");

        // 下载地址白名单
        String goodUrl = "https://github.com/xf94666/agent-monitor/releases/download/v0.0.6/agent-monitor.apk";
        String apiAssetUrl = "https://api.github.com/repos/xf94666/agent-monitor/releases/assets/123";
        eq("url-good-download", UpdateLogic.validateApkUrl(goodUrl), goodUrl);
        eq("url-good-asset", UpdateLogic.validateApkUrl(apiAssetUrl), apiAssetUrl);
        eq("url-http", UpdateLogic.validateApkUrl("http://github.com/xf94666/agent-monitor/releases/download/v1/agent-monitor.apk"), null);
        eq("url-evil-prefix", UpdateLogic.validateApkUrl("https://github.com.evil.com/xf94666/agent-monitor/releases/download/v1/a.apk"), null);
        eq("url-other-host", UpdateLogic.validateApkUrl("https://evil.example/agent-monitor.apk"), null);
        eq("url-path-traversal", UpdateLogic.validateApkUrl("https://github.com/xf94666/agent-monitor/releases/download/../evil.apk"), null);
        eq("url-space", UpdateLogic.validateApkUrl("https://github.com/xf94666/agent-monitor/releases/download/v1/a.apk x"), null);
        eq("url-null", UpdateLogic.validateApkUrl(null), null);

        // GitHub Releases JSON 解析
        UpdateLogic.ReleaseInfo r = UpdateLogic.parseLatestRelease(json("v0.0.6", "agent-monitor.apk", goodUrl));
        ok("parse-not-null", r != null, "release null");
        if (r != null) {
            eq("parse-version", r.version, "0.0.6");
            eq("parse-url", r.apkUrl, goodUrl);
            ok("parse-size", r.apkSize == 12345L, "size=" + r.apkSize);
        }
        UpdateLogic.ReleaseInfo missingAsset = UpdateLogic.parseLatestRelease(json("v0.0.6", "other.apk", goodUrl));
        ok("parse-missing-asset", missingAsset == null, "expected null");
        UpdateLogic.ReleaseInfo badUrl = UpdateLogic.parseLatestRelease(json("v0.0.6", "agent-monitor.apk", "http://evil.example/agent-monitor.apk"));
        ok("parse-bad-url", badUrl == null, "expected null");
        ok("parse-malformed", UpdateLogic.parseLatestRelease("{\\"tag_name\\":") == null, "expected null");
        ok("parse-empty", UpdateLogic.parseLatestRelease("") == null, "expected null");
        ok("parse-null", UpdateLogic.parseLatestRelease(null) == null, "expected null");

        // 检查决策：自动检查静默 / 手动检查提示 / 新版本按开关决定是否下载
        UpdateLogic.CheckDecision d1 = UpdateLogic.decideCheck(false, true, "0.0.5", "0.0.5", null);
        eq("decide-auto-latest-action", d1.action, UpdateLogic.ACTION_NONE);
        UpdateLogic.CheckDecision d2 = UpdateLogic.decideCheck(true, true, "0.0.5", "0.0.5", null);
        eq("decide-manual-latest-action", d2.action, UpdateLogic.ACTION_LATEST);
        eq("decide-manual-latest-status", d2.status, "latest");
        eq("decide-manual-latest-available", d2.available, false);
        eq("decide-manual-latest-msg", d2.message, "当前已是最新版本 v0.0.5");
        UpdateLogic.CheckDecision d3 = UpdateLogic.decideCheck(false, true, "0.0.5", null, "检查更新失败，请检查网络后重试");
        eq("decide-auto-error-silent", d3.action, UpdateLogic.ACTION_NONE);
        UpdateLogic.CheckDecision d4 = UpdateLogic.decideCheck(true, true, "0.0.5", null, "检查更新失败，请检查网络后重试");
        eq("decide-manual-error-action", d4.action, UpdateLogic.ACTION_ERROR);
        eq("decide-manual-error-status", d4.status, "error");
        eq("decide-manual-error-available", d4.available, false);
        eq("decide-manual-error-msg", d4.message, "检查更新失败，请检查网络后重试");
        UpdateLogic.CheckDecision d5 = UpdateLogic.decideCheck(false, true, "0.0.5", "v0.0.6", null);
        eq("decide-auto-update-download", d5.action, UpdateLogic.ACTION_DOWNLOAD);
        eq("decide-auto-update-status", d5.status, "downloading");
        eq("decide-auto-update-available", d5.available, true);
        eq("decide-auto-update-latest", d5.latestVersion, "0.0.6");
        eq("decide-auto-update-msg", d5.message, "发现新版本 v0.0.6，正在下载…");
        UpdateLogic.CheckDecision d6 = UpdateLogic.decideCheck(true, false, "0.0.5", "v0.0.6", null);
        eq("decide-manual-autooff-action", d6.action, UpdateLogic.ACTION_AVAILABLE);
        eq("decide-manual-autooff-status", d6.status, "available");
        eq("decide-manual-autooff-available", d6.available, true);
        eq("decide-manual-autooff-msg", d6.message, "发现新版本 v0.0.6（当前 v0.0.5），自动更新已关闭");
        UpdateLogic.CheckDecision d7 = UpdateLogic.decideCheck(false, false, "0.0.5", "v0.0.6", null);
        eq("decide-auto-autooff-silent", d7.action, UpdateLogic.ACTION_NONE);
        UpdateLogic.CheckDecision d8 = UpdateLogic.decideCheck(true, true, "0.0.5", "v0.0.6", null);
        eq("decide-manual-autoon-download", d8.action, UpdateLogic.ACTION_DOWNLOAD);

        // 6 小时自动检查节流
        long h = 60L * 60L * 1000L;
        ok("autocheck-disabled", !UpdateLogic.shouldAutoCheck(false, 0L, 1000L), "disabled");
        ok("autocheck-never", UpdateLogic.shouldAutoCheck(true, 0L, 1000L), "never");
        ok("autocheck-before-interval", !UpdateLogic.shouldAutoCheck(true, 1000L, 1000L + 6 * h - 1), "before 6h");
        ok("autocheck-at-interval", UpdateLogic.shouldAutoCheck(true, 1000L, 1000L + 6 * h), "at 6h");
        ok("autocheck-clock-rollback", UpdateLogic.shouldAutoCheck(true, 5000L, 1000L), "clock rollback");

        out.println("SUMMARY|pass=" + pass + "|fail=" + fail);
        if (fail > 0) System.exit(1);
    }
}
`;
  fs.writeFileSync(harnessPath, harness, 'utf8');
  const compile = spawnSync(javac, ['-encoding', 'UTF-8', '-d', tmpDir,
    path.join(ROOT, 'android/src/com/agentmonitor/app/UpdateLogic.java'), harnessPath],
    { encoding: 'utf8', timeout: 60000 });
  check(compile.status === 0, `UpdateLogic 运行时用例编译失败：${(compile.stderr || '').trim()}`);
  if (compile.status !== 0) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }
  const run = spawnSync(javaBin, ['-Dfile.encoding=UTF-8', '-cp', tmpDir, 'UpdateLogicHarness'],
    { encoding: 'utf8', timeout: 60000 });
  const lines = (run.stdout || '').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    if (line.startsWith('PASS|')) {
      check(true, '');
    } else if (line.startsWith('FAIL|')) {
      const [, name, detail] = line.split('|');
      check(false, `运行时用例失败：${name}（${detail || ''}）`);
    }
  }
  check(run.status === 0, `UpdateLogic 运行时用例退出码非 0：${run.status} ${(run.stderr || '').trim()}`);
  check(lines.some((l) => l.startsWith('SUMMARY|')), 'UpdateLogic 运行时用例输出汇总');
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

runUpdateLogicRuntimeChecks();

// ============================================================
// 2. 实现审计：真实更新检查/下载/安装，禁止占位实现
// ============================================================
function auditUpdateImplementation(javaSrc, manifestSrc, logicSrc) {
  const issues = [];
  const require = (cond, msg) => {
    if (!cond) issues.push(msg);
  };

  require(/UPDATE_API_URL\s*=\s*\n?\s*"https:\/\/api\.github\.com\/repos\/xf94666\/agent-monitor\/releases\/latest"/.test(logicSrc),
    'UpdateLogic 声明 GitHub Releases latest API 地址');
  require(/private UpdateLogic\.ReleaseInfo fetchLatestRelease\(\)\s+throws IOException/.test(javaSrc),
    'MainActivity 存在真实联网方法 fetchLatestRelease()');
  const fetchBlock = methodBlock(javaSrc, /private UpdateLogic\.ReleaseInfo fetchLatestRelease\(\)[^{]*\{/);
  require(fetchBlock.length > 0, '可读取 fetchLatestRelease() 方法体');
  const fetchBody = fetchBlock.replace(/\}\s*$/, '');
  require(!/^\s*return\s+(null|"")\s*;\s*$/.test(fetchBody.trim()),
    'fetchLatestRelease() 不能是 return null 占位实现');
  require(!/new\s+UpdateLogic\.ReleaseInfo\s*\(/.test(fetchBody),
    'fetchLatestRelease() 不得硬编码构造 ReleaseInfo 桩');
  require(/HttpsURLConnection/.test(fetchBlock) && /getResponseCode\(\)/.test(fetchBlock),
    'fetchLatestRelease() 使用 HttpsURLConnection 并校验 HTTP 状态码');
  require(/User-Agent/.test(fetchBlock) && /Accept/.test(fetchBlock),
    'fetchLatestRelease() 携带 GitHub API 所需请求头');
  require(/UpdateLogic\.parseLatestRelease\(/.test(fetchBlock),
    'fetchLatestRelease() 解析最新版本与 APK 附件');
  require(!/private String fetchLatestVersion\(\)\s*\{\s*return\s+null;\s*\}/.test(javaSrc),
    '不再保留 return null 的 fetchLatestVersion 占位扩展点');

  const checkBlock = methodBlock(javaSrc, /private void performUpdateCheck\([^)]*\)\s*\{/);
  require(/new Thread\(/.test(checkBlock) && /fetchLatestRelease\(/.test(checkBlock),
    'performUpdateCheck 在后台线程执行联网检查（不阻塞主线程）');
  require(/runOnUiThread\(/.test(checkBlock), 'performUpdateCheck 联网结果切回 UI 线程');
  require(/UpdateLogic\.decideCheck\(/.test(checkBlock), 'performUpdateCheck 使用 UpdateLogic.decideCheck 做版本决策');
  require(/applyCheckDecision\(/.test(checkBlock), 'performUpdateCheck 应用检查决策');

  const scheduleBlock = methodBlock(javaSrc, /private void scheduleAutoUpdateCheck\(\)\s*\{/);
  require(/UpdateLogic\.shouldAutoCheck\(/.test(scheduleBlock),
    'scheduleAutoUpdateCheck 用 UpdateLogic.shouldAutoCheck 做 6 小时节流');
  require(/prefs\(\)\.getLong\(KEY_LAST_AUTO_CHECK,\s*0L\)/.test(scheduleBlock),
    'scheduleAutoUpdateCheck 读取上次自动检查时间 KEY_LAST_AUTO_CHECK');
  require(/prefs\(\)\.edit\(\)\.putLong\(KEY_LAST_AUTO_CHECK,\s*now\)\.apply\(\)/.test(scheduleBlock),
    'scheduleAutoUpdateCheck 持久化写入 KEY_LAST_AUTO_CHECK（节流跨启动生效）');
  require(/performUpdateCheck\(false\)/.test(scheduleBlock),
    'scheduleAutoUpdateCheck 触发后台自动检查');
  const onCreateBlock = methodBlock(javaSrc, /protected void onCreate\(Bundle savedInstanceState\)\s*\{/);
  require(/scheduleAutoUpdateCheck\(\);/.test(onCreateBlock),
    'onCreate 调用 scheduleAutoUpdateCheck() 启用启动自动更新检查');
  require(/restorePendingDownload\(\);/.test(onCreateBlock),
    'onCreate 调用 restorePendingDownload() 接续未完成下载');

  require(/\bDownloadManager\b/.test(javaSrc) && /DownloadManager\.Request/.test(javaSrc),
    '下载使用系统 DownloadManager.Request');
  require(/setDestinationInExternalFilesDir\(/.test(javaSrc),
    'DownloadManager 下载到应用专属下载目录');
  require(/setMimeType\(UPDATE_APK_MIME\)/.test(javaSrc),
    '下载请求设置 APK MIME 类型');
  require(/enqueue\(request\)/.test(javaSrc), 'DownloadManager 真正 enqueue 下载请求');
  require(/getUriForDownloadedFile\(/.test(javaSrc),
    '下载完成后经 DownloadManager 获取可授权读取的 content URI');
  require(/STATUS_SUCCESSFUL/.test(javaSrc) && /STATUS_FAILED/.test(javaSrc),
    '轮询区分下载成功与失败状态');
  const downloadBlock = methodBlock(javaSrc,
    /private void startUpdateDownload\(final UpdateLogic\.ReleaseInfo release,[^)]*\)\s*\{/);
  require(/KEY_PENDING_DOWNLOAD_ID/.test(downloadBlock) && /KEY_PENDING_DOWNLOAD_VERSION/.test(downloadBlock),
    '开始下载时持久化待接续下载 id 与版本号');
  require(/putLong\(KEY_PENDING_DOWNLOAD_ID,\s*id\)/.test(downloadBlock) &&
    /putString\(KEY_PENDING_DOWNLOAD_VERSION,\s*release\.version\)/.test(downloadBlock),
  '开始下载写入 KEY_PENDING_DOWNLOAD_ID/KEY_PENDING_DOWNLOAD_VERSION 供重启接续');
  const restoreBlock = methodBlock(javaSrc, /private void restorePendingDownload\(\)\s*\{/);
  require(/KEY_PENDING_DOWNLOAD_ID/.test(restoreBlock) && /KEY_PENDING_DOWNLOAD_VERSION/.test(restoreBlock),
    'restorePendingDownload 读取待接续下载 id 与版本号');
  require(/STATUS_SUCCESSFUL[\s\S]*?requestInstall\(/.test(restoreBlock),
    'restorePendingDownload：已下载完成直接走安装');
  require(/STATUS_RUNNING[\s\S]*?scheduleDownloadPoll\(\)/.test(restoreBlock),
    'restorePendingDownload：进行中的下载继续轮询');
  require(/else\s*\{\s*clearPendingDownload\(\);\s*\}/.test(restoreBlock),
    'restorePendingDownload：失效/失败的下载清理状态');
  require(/setInstanceFollowRedirects\(false\)/.test(javaSrc),
    '更新 API 请求禁止重定向，避免被引导到非白名单地址');

  require(/Intent\.ACTION_VIEW/.test(javaSrc) && /setDataAndType\(apkUri,\s*UPDATE_APK_MIME\)/.test(javaSrc),
    '安装通过 ACTION_VIEW + APK MIME 拉起系统安装器');
  require(/FLAG_GRANT_READ_URI_PERMISSION/.test(javaSrc),
    '安装 Intent 授予安装器读取 APK content URI 的权限');
  require(/canRequestPackageInstalls\(\)/.test(javaSrc) && /ACTION_MANAGE_UNKNOWN_APP_SOURCES/.test(javaSrc),
    'Android 8+ 检查并引导「安装未知应用」授权');
  const requestInstallBlock = methodBlock(javaSrc,
    /private void requestInstall\(Uri apkUri, String version, String currentVersion\)\s*\{/);
  require(/pendingInstallUri\s*=\s*apkUri\.toString\(\)/.test(requestInstallBlock) &&
    /pendingInstallVersion\s*=\s*version/.test(requestInstallBlock),
  'requestInstall 暂存待安装 URI 与版本号，授权返回后可继续');
  const resumeBlock = methodBlock(javaSrc, /private void resumePendingInstall\(\)\s*\{/);
  require(/pendingInstallUri/.test(resumeBlock) && /pendingInstallVersion/.test(resumeBlock),
    'resumePendingInstall 读取暂存的待安装 URI 与版本号');
  require(/canRequestPackageInstalls\(\)[\s\S]*?pendingInstallUri\s*=\s*null[\s\S]*?dispatchUpdateCheckResult\("permission"/.test(resumeBlock),
    'resumePendingInstall：返回后仍未授权则清理暂存并分发 permission 状态');
  require(/launchInstaller\(Uri\.parse\(uri\)/.test(resumeBlock),
    'resumePendingInstall：已授权则拉起安装器继续安装');
  const onResumeBlock = methodBlock(javaSrc, /protected void onResume\(\)\s*\{/);
  require(/resumePendingInstall\(\);/.test(onResumeBlock),
    'onResume 调用 resumePendingInstall() 完成授权往返');
  require(/JavascriptInterface[\s\S]*?public void reconfigure\(\)/.test(javaSrc) &&
    /JavascriptInterface[\s\S]*?public boolean beginUnifiedAuth\(/.test(javaSrc) &&
    /JavascriptInterface[\s\S]*?public boolean setAutoUpdate\(/.test(javaSrc),
  'AndroidBridge 保留 reconfigure/beginUnifiedAuth/setAutoUpdate 等页面调用的桥接方法');

  require(/android\.permission\.INTERNET/.test(manifestSrc), 'Manifest 保留 INTERNET 权限');
  require(/android\.permission\.REQUEST_INSTALL_PACKAGES/.test(manifestSrc),
    'Manifest 声明 REQUEST_INSTALL_PACKAGES 权限');

  require(/https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(javaSrc) === false,
    'MainActivity 不写死除 UpdateLogic 白名单外的外部地址');
  require(/web\.addJavascriptInterface\(new AndroidBridge\(\),\s*"AndroidHost"\)/.test(javaSrc),
    'WebView 桥接注册名固定为 AndroidHost（与 mobile.html 调用一致）');
  const urls = [...logicSrc.matchAll(/https?:\/\/[^"\s]+/g)].map((m) => m[0]);
  require(urls.length > 0 && urls.every((u) =>
    /^https:\/\/(api\.)?github\.com\/(repos\/)?xf94666\/agent-monitor\/releases\//.test(u)),
  'UpdateLogic 中的外部地址仅为本仓库 GitHub Releases 的 HTTPS 地址');
  require(!/\bLog\.(d|i|w|e|v|println)/.test(javaSrc),
    'MainActivity 不通过 Log.* 记录更新检查过程');

  return issues;
}

const realIssues = auditUpdateImplementation(java, manifest, logicJava);
check(realIssues.length === 0,
  `真实实现审计通过${realIssues.length ? '（问题：' + realIssues.join('；') + '）' : ''}`);

// ============================================================
// 3. 防占位自测：人为退化后审计必须失败
// ============================================================
function expectAuditCatches(label, mutatedJava, mutatedManifest, expectedIssuePattern) {
  const issues = auditUpdateImplementation(mutatedJava, mutatedManifest, logicJava);
  check(issues.length > 0 && issues.some((x) => expectedIssuePattern.test(x)),
    `防占位自测：${label} 必须被审计检出${issues.length ? '' : '（未检出任何问题）'}`);
}

const placeholderFetch = java.replace(
  /private UpdateLogic\.ReleaseInfo fetchLatestRelease\(\)[\s\S]*?\r?\n    \}\r?\n\r?\n    private static String readResponseUtf8/,
  'private UpdateLogic.ReleaseInfo fetchLatestRelease() throws IOException {\n        return null;\n    }\n\n    private static String readResponseUtf8');
check(placeholderFetch !== java, '防占位自测：成功构造 fetchLatestRelease 占位变体');
expectAuditCatches('fetchLatestRelease 改回 return null', placeholderFetch, manifest, /占位实现|不能是 return null/);

const noDownload = java.replace(/DownloadManager/g, 'NoDownloadManager');
expectAuditCatches('移除 DownloadManager 下载实现', noDownload, manifest, /DownloadManager|下载/);

const noInstall = java.replace(/ACTION_MANAGE_UNKNOWN_APP_SOURCES/g, 'ACTION_APPLICATION_DETAILS_SETTINGS');
expectAuditCatches('移除安装未知应用授权引导', noInstall, manifest, /安装未知应用/);

const noManifestPerm = manifest.replace(/\s*<uses-permission[^>]*REQUEST_INSTALL_PACKAGES[^>]*\/>/, '');
expectAuditCatches('移除 Manifest REQUEST_INSTALL_PACKAGES 权限', java, noManifestPerm, /REQUEST_INSTALL_PACKAGES/);

const noAutoSchedule = java.replace(/\n\s*scheduleAutoUpdateCheck\(\);/, '\n');
expectAuditCatches('移除 onCreate 启动自动检查调度', noAutoSchedule, manifest, /scheduleAutoUpdateCheck/);

const noThrottlePersist = java.replace(
  /\n\s*prefs\(\)\.edit\(\)\.putLong\(KEY_LAST_AUTO_CHECK,\s*now\)\.apply\(\);/, '\n');
expectAuditCatches('移除自动检查时间持久化写入', noThrottlePersist, manifest, /KEY_LAST_AUTO_CHECK/);

const noRestoreCall = java.replace(/\n\s*restorePendingDownload\(\);/, '\n');
expectAuditCatches('移除 onCreate 重启接续调用', noRestoreCall, manifest, /restorePendingDownload/);

const noPendingStash = java.replace(/pendingInstallUri\s*=\s*apkUri\.toString\(\);/, 'pendingInstallUri = null;');
expectAuditCatches('移除授权前待安装 URI 暂存', noPendingStash, manifest, /pendingInstallUri|暂存/);

const wrongBridgeName = java.replace(/new AndroidBridge\(\),\s*"AndroidHost"/, 'new AndroidBridge(), "Host"');
expectAuditCatches('修改 WebView 桥接注册名', wrongBridgeName, manifest, /AndroidHost/);

// ============================================================
// 4. MainActivity 更新桥接契约
// ============================================================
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

const checkUpdateBlock = methodBlock(java, /@JavascriptInterface\s*\n\s*public void checkUpdate\(\)\s*\{/);
check(/@JavascriptInterface\s*\n\s*public void checkUpdate\(\)/.test(java),
  'checkUpdate 为 @JavascriptInterface，无参 void');
check(/runOnUiThread\(\s*new Runnable\(\)/.test(checkUpdateBlock),
  'checkUpdate 经 runOnUiThread 切回 UI 线程');
check(/performUpdateCheck\(true\)/.test(checkUpdateBlock),
  'checkUpdate 调用 performUpdateCheck(true) 手动检查');

check(/getPackageInfo\(getPackageName\(\),\s*0\)/.test(java),
  '读取当前版本使用 PackageManager getPackageInfo(getPackageName(), 0)');
check(/versionName/.test(java), '从 packageInfo 取 versionName');
check(/"0\.0\.6"/.test(java), '版本读取异常/空时回退 "0.0.6"');
check(/static int compareVersions\(String\s+a,\s+String\s+b\)/.test(java) &&
  /UpdateLogic\.compareVersions\(a,\s*b\)/.test(java),
'MainActivity.compareVersions 委托 UpdateLogic，避免双份实现漂移');

// dispatchUpdateCheckResult：JS 回调注入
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

// ============================================================
// 5. mobile.html 集成断言
// ============================================================
check(mobile.includes('__agentMonitorOnUpdateCheck'),
  'mobile.html 注册 window.__agentMonitorOnUpdateCheck 回调');
check(/AndroidHost|h\./.test(mobile) && /checkUpdate/.test(mobile),
  'mobile.html 经 AndroidHost.checkUpdate 触发检查更新');
check(/setAutoUpdate/.test(mobile), 'mobile.html 调用 AndroidHost.setAutoUpdate');
check(/isAutoUpdateEnabled/.test(mobile), 'mobile.html 读取 AndroidHost.isAutoUpdateEnabled');
check(/reconfigure/.test(mobile), 'mobile.html 保留 AndroidHost.reconfigure 配置入口');

check(mobile.includes('请在 Android App 的「服务器配置」中管理服务器'),
  '无 bridge 时服务器配置走 toast 提示「请在 Android App 的「服务器配置」中管理服务器」');
check(mobile.includes('当前为网页版，请在 Android App 中检查更新'),
  '无 bridge 时检查更新提示「当前为网页版，请在 Android App 中检查更新」（不静默）');

const openConfigBlock = methodBlock(mobile, /function openServerConfig\(\)\s*\{/);
check(openConfigBlock && !/showLogin\(/.test(openConfigBlock),
  'openServerConfig 无 bridge 分支不调用 showLogin（不跳登录页）');

check(/id="updateStatus"/.test(mobile), 'mobile.html 存在 #updateStatus 状态元素');
check(/id="appToast"/.test(mobile), 'mobile.html 存在 #appToast 全局 toast 元素');
check(/function showToast\(/.test(mobile), 'mobile.html 提供 showToast(msg, ms) 全局提示函数');

const timeoutMatch = mobile.match(/updateCheckTimer\s*=\s*setTimeout\([\s\S]*?,\s*(\d+)\s*\);/);
check(timeoutMatch && Number(timeoutMatch[1]) >= 15000,
  `mobile.html 检查更新超时 ≥ 15 秒，覆盖原生联网请求（实际：${timeoutMatch ? timeoutMatch[1] : '未找到'}）`);

// ---------- 汇总 ----------
console.log(`通过断言：${passes}；失败：${failures.length}`);
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过。');