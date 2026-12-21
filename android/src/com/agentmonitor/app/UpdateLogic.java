package com.agentmonitor.app;

/**
 * 自动更新纯 Java 逻辑（不依赖 Android API，可在 JVM 上直接单测）：
 * - 版本号规范化/比较与是否有新版本判定；
 * - GitHub Releases 最新版响应解析（tag_name + agent-monitor.apk 附件）；
 * - 下载地址白名单校验（仅允许本仓库 GitHub Releases 的 HTTPS 附件）；
 * - 自动检查节流判定。
 */
public final class UpdateLogic {

    public static final String UPDATE_API_URL =
            "https://api.github.com/repos/xf94666/agent-monitor/releases/latest";
    public static final String APK_ASSET_NAME = "agent-monitor.apk";
    public static final String APK_DOWNLOAD_PREFIX =
            "https://github.com/xf94666/agent-monitor/releases/download/";
    public static final String APK_ASSET_API_PREFIX =
            "https://api.github.com/repos/xf94666/agent-monitor/releases/assets/";
    /** 应用启动时自动检查更新的最小间隔：6 小时。 */
    public static final long AUTO_CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L;

    private UpdateLogic() {}

    /** 最新版本信息：规范化后的版本号（不含 v 前缀）与已校验的 APK 下载地址。 */
    public static final class ReleaseInfo {
        public final String version;
        public final String apkUrl;
        public final long apkSize;

        public ReleaseInfo(String version, String apkUrl, long apkSize) {
            this.version = version;
            this.apkUrl = apkUrl;
            this.apkSize = apkSize;
        }
    }

    /** 规范化版本/tag：去除首尾空白与一个或多个 v/V 前缀；空值或非数字开头返回 null。 */
    public static String normalizeVersion(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        while (s.startsWith("v") || s.startsWith("V")) {
            s = s.substring(1).trim();
        }
        if (s.isEmpty()) return null;
        if (s.charAt(0) < '0' || s.charAt(0) > '9') return null;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c <= ' ' || c > '~') return null;
        }
        return s;
    }

    /** 是否有新版本：规范化后按段比较，latest > current 才返回 true；非法输入返回 false。 */
    public static boolean isNewer(String latest, String current) {
        String l = normalizeVersion(latest);
        String c = normalizeVersion(current);
        if (l == null || c == null) return false;
        return compareVersions(l, c) > 0;
    }

    /**
     * 版本号比较：按 '.' 分段数字比较，缺段按 0；非法/空段按 0 处理。
     * 返回 -1（a<b）、0（相等）、1（a>b）。
     */
    public static int compareVersions(String a, String b) {
        String na = normalizeVersion(a);
        String nb = normalizeVersion(b);
        String[] aa = na == null ? new String[0] : na.split("\\.");
        String[] bb = nb == null ? new String[0] : nb.split("\\.");
        int len = Math.max(aa.length, bb.length);
        for (int i = 0; i < len; i++) {
            int x = i < aa.length ? versionSegment(aa[i]) : 0;
            int y = i < bb.length ? versionSegment(bb[i]) : 0;
            if (x != y) return x < y ? -1 : 1;
        }
        return 0;
    }

    /** 解析单个版本段：含非数字字符或空/null 时按 0 处理。 */
    private static int versionSegment(String seg) {
        if (seg == null) return 0;
        String s = seg.trim();
        if (s.isEmpty()) return 0;
        long value = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c < '0' || c > '9') return 0;
            value = value * 10 + (c - '0');
            if (value > Integer.MAX_VALUE) return Integer.MAX_VALUE;
        }
        return (int) value;
    }

    /**
     * 校验 APK 下载地址：必须是本仓库 GitHub Releases 的 HTTPS 附件地址。
     * 不合法返回 null。
     */
    public static String validateApkUrl(String url) {
        if (url == null) return null;
        String s = url.trim();
        if (s.isEmpty() || s.length() > 2048 || s.contains("..")) return null;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c <= ' ' || c > '~') return null;
        }
        if (!s.startsWith(APK_DOWNLOAD_PREFIX) && !s.startsWith(APK_ASSET_API_PREFIX)) {
            return null;
        }
        return s;
    }

    /**
     * 解析 GitHub Releases latest 响应：读取 tag_name 与 assets 中名为
     * agent-monitor.apk 的 browser_download_url。响应非法/缺少附件/地址不合法返回 null。
     */
    public static ReleaseInfo parseLatestRelease(String json) {
        if (json == null) return null;
        try {
            JsonCursor c = new JsonCursor(json);
            c.skipWs();
            c.expect('{');
            String tag = null;
            Asset asset = null;
            c.skipWs();
            while (c.peek() != '}') {
                String key = c.readString();
                c.skipWs();
                c.expect(':');
                c.skipWs();
                if ("tag_name".equals(key)) {
                    tag = c.readString();
                } else if ("assets".equals(key)) {
                    Asset matched = c.readAssets();
                    if (matched != null) asset = matched;
                } else {
                    c.skipValue();
                }
                c.skipWs();
                char ch = c.peek();
                if (ch == ',') {
                    c.next();
                    c.skipWs();
                } else if (ch == '}') {
                    break;
                } else {
                    return null;
                }
            }
            c.expect('}');
            String version = normalizeVersion(tag);
            String url = validateApkUrl(asset == null ? null : asset.url);
            if (version == null || url == null) return null;
            return new ReleaseInfo(version, url, asset.size);
        } catch (RuntimeException e) {
            return null;
        }
    }

    /** 检查结果动作：不提示、已是最新、有更新但不下载、自动下载、错误。 */
    public static final int ACTION_NONE = 0;
    public static final int ACTION_LATEST = 1;
    public static final int ACTION_AVAILABLE = 2;
    public static final int ACTION_DOWNLOAD = 3;
    public static final int ACTION_ERROR = 4;

    /** 更新检查决策：动作、页面状态、是否有新版本、最新版本号与提示文案。 */
    public static final class CheckDecision {
        public final int action;
        public final String status;
        public final boolean available;
        public final String latestVersion;
        public final String message;

        public CheckDecision(int action, String status, boolean available,
                String latestVersion, String message) {
            this.action = action;
            this.status = status;
            this.available = available;
            this.latestVersion = latestVersion;
            this.message = message;
        }
    }

    private static CheckDecision noDecision() {
        return new CheckDecision(ACTION_NONE, "none", false, "", "");
    }

    /**
     * 检查结果决策：
     * - 出错：仅手动检查提示错误，自动检查静默；
     * - 已是最新：仅手动检查提示，自动检查静默；
     * - 有新版本且关闭自动更新：仅手动检查提示发现新版本但不下载；
     * - 有新版本且开启自动更新：进入下载（自动/手动检查均提示）。
     */
    public static CheckDecision decideCheck(boolean userInitiated, boolean autoUpdate,
            String currentVersion, String latestVersion, String errorMessage) {
        String current = normalizeVersion(currentVersion);
        if (current == null) {
            current = currentVersion == null ? "" : currentVersion.trim();
        }
        if (errorMessage != null) {
            if (!userInitiated) return noDecision();
            return new CheckDecision(ACTION_ERROR, "error", false, current, errorMessage);
        }
        String latest = normalizeVersion(latestVersion);
        if (latest == null || current.isEmpty() || compareVersions(latest, current) <= 0) {
            if (!userInitiated) return noDecision();
            return new CheckDecision(ACTION_LATEST, "latest", false, current,
                    "当前已是最新版本 v" + current);
        }
        if (!autoUpdate) {
            if (!userInitiated) return noDecision();
            return new CheckDecision(ACTION_AVAILABLE, "available", true, latest,
                    "发现新版本 v" + latest + "（当前 v" + current + "），自动更新已关闭");
        }
        return new CheckDecision(ACTION_DOWNLOAD, "downloading", true, latest,
                "发现新版本 v" + latest + "，正在下载…");
    }

    /** 是否到了自动检查时间：关闭自动更新不检查；从未检查/时钟回拨/超过间隔则检查。 */
    public static boolean shouldAutoCheck(boolean enabled, long lastCheckMs, long nowMs) {
        if (!enabled) return false;
        if (lastCheckMs <= 0 || nowMs < lastCheckMs) return true;
        return nowMs - lastCheckMs >= AUTO_CHECK_INTERVAL_MS;
    }

    private static final class Asset {
        String name;
        String url;
        long size;
    }

    private static Asset readAsset(JsonCursor c) {
        Asset a = new Asset();
        c.skipWs();
        c.expect('{');
        c.skipWs();
        while (c.peek() != '}') {
            String key = c.readString();
            c.skipWs();
            c.expect(':');
            c.skipWs();
            if ("name".equals(key)) {
                a.name = c.readString();
            } else if ("browser_download_url".equals(key)) {
                a.url = c.readString();
            } else if ("size".equals(key)) {
                a.size = c.readLong();
            } else {
                c.skipValue();
            }
            c.skipWs();
            char ch = c.peek();
            if (ch == ',') {
                c.next();
                c.skipWs();
            } else if (ch == '}') {
                break;
            } else {
                throw new IllegalArgumentException("invalid asset object");
            }
        }
        c.expect('}');
        return a;
    }

    private static final class JsonCursor {
        private final String s;
        private int i;

        JsonCursor(String s) {
            this.s = s;
        }

        void skipWs() {
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') i++;
                else break;
            }
        }

        char peek() {
            if (i >= s.length()) throw new IllegalArgumentException("unexpected end");
            return s.charAt(i);
        }

        void next() {
            if (i >= s.length()) throw new IllegalArgumentException("unexpected end");
            i++;
        }

        void expect(char expected) {
            if (peek() != expected) throw new IllegalArgumentException("expected " + expected);
            i++;
        }

        String readString() {
            expect('"');
            StringBuilder sb = new StringBuilder();
            while (i < s.length()) {
                char c = s.charAt(i++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (i >= s.length()) throw new IllegalArgumentException("bad escape");
                    char e = s.charAt(i++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (i + 4 > s.length()) throw new IllegalArgumentException("bad unicode");
                            int cp = 0;
                            for (int k = 0; k < 4; k++) {
                                int d = Character.digit(s.charAt(i++), 16);
                                if (d < 0) throw new IllegalArgumentException("bad unicode");
                                cp = (cp << 4) | d;
                            }
                            sb.append((char) cp);
                            break;
                        default:
                            throw new IllegalArgumentException("bad escape");
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("unterminated string");
        }

        long readLong() {
            skipWs();
            boolean neg = false;
            if (peek() == '-') {
                neg = true;
                i++;
            }
            long value = 0;
            int digits = 0;
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c < '0' || c > '9') break;
                value = value * 10 + (c - '0');
                digits++;
                i++;
            }
            if (digits == 0) throw new IllegalArgumentException("bad number");
            return neg ? -value : value;
        }

        Asset readAssets() {
            expect('[');
            skipWs();
            Asset matched = null;
            while (peek() != ']') {
                if (peek() == '{') {
                    Asset a = readAsset(this);
                    if (matched == null && APK_ASSET_NAME.equals(a.name)) matched = a;
                } else {
                    skipValue();
                }
                skipWs();
                char ch = peek();
                if (ch == ',') {
                    next();
                    skipWs();
                } else if (ch == ']') {
                    break;
                } else {
                    throw new IllegalArgumentException("invalid assets array");
                }
            }
            expect(']');
            return matched;
        }

        void skipValue() {
            skipWs();
            char ch = peek();
            if (ch == '"') {
                readString();
                return;
            }
            if (ch == '{' || ch == '[') {
                char close = ch == '{' ? '}' : ']';
                next();
                skipWs();
                if (peek() == close) {
                    next();
                    return;
                }
                while (true) {
                    skipWs();
                    if (ch == '{') {
                        readString();
                        skipWs();
                        expect(':');
                        skipWs();
                    }
                    skipValue();
                    skipWs();
                    char sep = peek();
                    if (sep == ',') {
                        next();
                        continue;
                    }
                    if (sep == close) {
                        next();
                        return;
                    }
                    throw new IllegalArgumentException("invalid container");
                }
            }
            int start = i;
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c == ',' || c == '}' || c == ']' || c == ' ' || c == '\n' || c == '\r' || c == '\t') break;
                i++;
            }
            if (i == start) throw new IllegalArgumentException("invalid value");
        }
    }
}