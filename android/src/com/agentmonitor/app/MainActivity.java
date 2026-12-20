package com.agentmonitor.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URL;
import java.security.MessageDigest;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;

/**
 * Agent 进度 WebView 壳：
 * 首次启动由用户输入并保存服务器地址（仅 https，路径以 /monitor/ 结尾）；
 * 仅信任内置固定证书（assets/server-cert.cer），证书不匹配一律取消；
 * 离线 / 证书失败页可通过 JS bridge 重新配置服务器；
 * 统一账号授权通过 beginUnifiedAuth 拉起 App，回调经 agentmonitor://auth/callback 交回 JS。
 */
public class MainActivity extends Activity {

    private static final String PREFS_NAME = "agent_monitor_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_AUTO_UPDATE = "auto_update";
    private static final String AUTH_CALLBACK_SCHEME = "agentmonitor";
    private static final String AUTH_CALLBACK_HOST = "auth";
    private static final String AUTH_CALLBACK_PATH = "/callback";

    private FrameLayout root;
    private WebView web;
    private ProgressBar progress;
    private LinearLayout configView;
    private TextView configBack;
    private TextView configTitle;
    private TextView configDesc;
    private Button configSubmitBtn;
    private EditText serverInput;
    private TextView configError;
    private X509Certificate pinnedCert;
    private String savedUrl;
    private boolean sslMismatch;
    /** 早于页面加载完成到达的授权回调 URL，onPageFinished 后投递。 */
    private String pendingAuthCallbackUrl;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        applyChrome();

        pinnedCert = loadPinnedCert();

        root = new FrameLayout(this);
        root.setBackgroundColor(0xFFF2F4F7);

        web = new WebView(this);
        web.setBackgroundColor(0xFFF2F4F7);
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        progress = new ProgressBar(this);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.CENTER;
        root.addView(progress, lp);

        setContentView(root);

        WebView.setWebContentsDebuggingEnabled(true);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setTextZoom(100);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        if (Build.VERSION.SDK_INT >= 21) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }
        if (Build.VERSION.SDK_INT >= 29) {
            s.setForceDark(WebSettings.FORCE_DARK_OFF);
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= 21) cm.setAcceptThirdPartyCookies(web, true);

        web.addJavascriptInterface(new AndroidBridge(), "AndroidHost");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (progress != null) progress.setVisibility(View.GONE);
                CookieManager.getInstance().flush();
                flushPendingAuthCallback();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request != null && request.getUrl() != null
                        && isAuthCallbackUrl(request.getUrl().toString())) {
                    dispatchAuthCallback(request.getUrl().toString());
                    return true;
                }
                return super.shouldOverrideUrlLoading(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (isAuthCallbackUrl(url)) {
                    dispatchAuthCallback(url);
                    return true;
                }
                return super.shouldOverrideUrlLoading(view, url);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    if (progress != null) progress.setVisibility(View.GONE);
                    String failed = request.getUrl() == null ? "" : request.getUrl().toString();
                    if (view != null && !failed.startsWith("file:///android_asset/")) {
                        // 断网 / 加载失败：展示内置离线状态页
                        view.loadUrl("file:///android_asset/offline.html");
                    }
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                // 证书固定：仅内置证书匹配才放行，其余一律取消，绝不 proceed。
                if (error != null && isPinned(error.getCertificate())) {
                    handler.proceed();
                    return;
                }
                handler.cancel();
                sslMismatch = true;
                Toast.makeText(MainActivity.this,
                        "服务器证书不匹配，已拒绝连接", Toast.LENGTH_LONG).show();
                if (view != null) {
                    view.loadUrl("file:///android_asset/offline.html");
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("提示")
                        .setMessage(message)
                        .setPositiveButton("知道了", new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface dialog, int which) { result.confirm(); }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            @Override public void onCancel(DialogInterface dialog) { result.cancel(); }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("请确认")
                        .setMessage(message)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface dialog, int which) { result.confirm(); }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface dialog, int which) { result.cancel(); }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            @Override public void onCancel(DialogInterface dialog) { result.cancel(); }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue,
                                      final JsPromptResult result) {
                final EditText input = new EditText(MainActivity.this);
                input.setSingleLine(true);
                input.setText(defaultValue == null ? "" : defaultValue);
                input.setSelection(input.getText().length());
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("请输入")
                        .setMessage(message)
                        .setView(input)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface dialog, int which) {
                                result.confirm(input.getText().toString());
                            }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface dialog, int which) { result.cancel(); }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            @Override public void onCancel(DialogInterface dialog) { result.cancel(); }
                        })
                        .show();
                return true;
            }
        });

        // onCreate 自带回调 data（Activity 重建 / 深链冷启动）：暂存后随页面加载投递。
        handleAuthCallbackIntent(getIntent());

        savedUrl = prefs().getString(KEY_SERVER_URL, "");
        if (savedUrl != null && !savedUrl.isEmpty()) {
            openWeb(savedUrl);
        } else {
            showConfigView();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleAuthCallbackIntent(intent);
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
    }

    private void applyChrome() {
        Window w = getWindow();
        w.setStatusBarColor(0xFFF2F4F7);
        w.setNavigationBarColor(0xFFFFFFFF);
    }

    /**
     * 判断目标 URL 是否为 Agent 监控授权回调：
     * scheme=agentmonitor、host=auth、path=/callback，大小写不敏感；其余 URL 不拦截。
     */
    private static boolean isAuthCallbackUrl(String url) {
        if (url == null) return false;
        try {
            Uri u = Uri.parse(url);
            String scheme = u.getScheme();
            String host = u.getHost();
            String path = u.getPath();
            if (scheme == null || host == null || path == null) return false;
            return scheme.equalsIgnoreCase(AUTH_CALLBACK_SCHEME)
                    && host.equalsIgnoreCase(AUTH_CALLBACK_HOST)
                    && path.equalsIgnoreCase(AUTH_CALLBACK_PATH);
        } catch (Exception e) {
            return false;
        }
    }

    private void handleAuthCallbackIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        if (data == null) return;
        String url = data.toString();
        if (!isAuthCallbackUrl(url)) return;
        pendingAuthCallbackUrl = url;
        flushPendingAuthCallback();
    }

    /** 把回调 URL 注入 WebView JS；code/token 不写入日志。 */
    private void dispatchAuthCallback(String url) {
        if (web == null || url == null) return;
        try {
            String js = "window.__agentMonitorOnNativeAuthCallback && window.__agentMonitorOnNativeAuthCallback("
                    + JSONObject.quote(url) + ")";
            web.evaluateJavascript(js, null);
        } catch (Exception e) {
            // 注入失败不记录敏感参数，交由 JS 侧超时/回退处理。
        }
    }

    private void flushPendingAuthCallback() {
        if (pendingAuthCallbackUrl == null) return;
        String pending = pendingAuthCallbackUrl;
        pendingAuthCallbackUrl = null;
        dispatchAuthCallback(pending);
    }

    /**
     * 规范化用户输入的服务器地址。
     * 返回规范化后的 https 地址（路径以 /monitor/ 结尾）；输入非法时返回 null。
     */
    static String normalizeServerUrl(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty()) return null;
        // 仅允许 https：显式 http:// 直接拒绝。
        if (s.toLowerCase().startsWith("http://")) return null;
        if (!s.toLowerCase().startsWith("https://")) {
            s = "https://" + s;
        }
        try {
            URL url = new URL(s);
            String host = url.getHost();
            if (host == null || host.isEmpty()) return null;
            if (!host.matches("[A-Za-z0-9.\\-:]+")) return null;
            String path = url.getPath();
            if (path == null || path.isEmpty()) path = "/";
            if (!path.endsWith("/")) path = path + "/";
            if (!path.endsWith("/monitor/")) {
                path = path.substring(0, path.length() - 1) + "/monitor/";
            }
            int port = url.getPort();
            return "https://" + host + (port == -1 ? "" : ":" + port) + path;
        } catch (Exception e) {
            return null;
        }
    }

    private static String validationFailureReason(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "请输入服务器地址";
        String s = raw.trim();
        if (s.toLowerCase().startsWith("http://")) {
            return "仅支持 https 服务器地址，请勿使用 http://";
        }
        return "服务器地址格式不正确，请输入域名或 IP（可带路径）";
    }

    private void buildConfigView() {
        configView = new LinearLayout(this);
        configView.setOrientation(LinearLayout.VERTICAL);
        configView.setGravity(Gravity.CENTER_HORIZONTAL);
        configView.setBackgroundColor(0xFFF2F4F7);
        int pad = dp(16);
        configView.setPadding(pad, dp(10), pad, dp(20));
        int innerWidth = Math.min(getResources().getDisplayMetrics().widthPixels - pad * 2, dp(620));
        if (innerWidth <= 0) innerWidth = ViewGroup.LayoutParams.MATCH_PARENT;

        // 顶部返回：从应用内进入配置时，返回后继续停留在原 WebView，不清登录态。
        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        configBack = new TextView(this);
        configBack.setText("‹ 返回");
        configBack.setTextSize(15);
        configBack.setTypeface(Typeface.DEFAULT_BOLD);
        configBack.setTextColor(0xFF0A84FF);
        configBack.setContentDescription("返回");
        configBack.setGravity(Gravity.CENTER_VERTICAL);
        configBack.setPadding(dp(4), 0, dp(12), 0);
        configBack.setMinWidth(dp(48));
        configBack.setMinHeight(dp(44));
        configBack.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onConfigBack(); }
        });
        topBar.addView(configBack, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(44)));
        configView.addView(topBar, new LinearLayout.LayoutParams(innerWidth, dp(44)));

        // 品牌图标：代码绘制浅蓝圆角底 + 字母徽标，不引用外部资源。
        LinearLayout brand = new LinearLayout(this);
        brand.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams brandLp = new LinearLayout.LayoutParams(
                innerWidth, ViewGroup.LayoutParams.WRAP_CONTENT);
        brandLp.topMargin = dp(4);
        brandLp.bottomMargin = dp(24);

        GradientDrawable iconBg = new GradientDrawable();
        iconBg.setColor(0xFFE8F3FF);
        iconBg.setCornerRadius(dp(20));
        TextView icon = new TextView(this);
        icon.setBackground(iconBg);
        icon.setText("AM");
        icon.setTextSize(24);
        icon.setTypeface(Typeface.DEFAULT_BOLD);
        icon.setTextColor(0xFF0A84FF);
        icon.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams iconLp = new LinearLayout.LayoutParams(dp(64), dp(64));
        iconLp.bottomMargin = dp(16);
        brand.addView(icon, iconLp);

        configTitle = new TextView(this);
        configTitle.setText("连接你的服务器");
        configTitle.setTextSize(30);
        configTitle.setTypeface(Typeface.DEFAULT_BOLD);
        configTitle.setTextColor(0xFF111827);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                innerWidth, ViewGroup.LayoutParams.WRAP_CONTENT);
        titleLp.bottomMargin = dp(10);
        brand.addView(configTitle, titleLp);

        configDesc = new TextView(this);
        configDesc.setText("连接本机 Agent 运行所在的服务，查看实时进度与状态。");
        configDesc.setTextSize(14);
        configDesc.setTextColor(0xFF6B7280);
        configDesc.setLineSpacing(dp(2), 1f);
        brand.addView(configDesc, new LinearLayout.LayoutParams(
                innerWidth, ViewGroup.LayoutParams.WRAP_CONTENT));

        configView.addView(brand, brandLp);

        // 纯白大圆角卡片（代码构造圆角，浅色主题下保持清晰对比）
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(0xFFFFFFFF);
        cardBg.setCornerRadius(dp(22));
        card.setBackground(cardBg);
        card.setElevation(dp(3));
        card.setPadding(dp(20), dp(22), dp(20), dp(22));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                innerWidth, ViewGroup.LayoutParams.WRAP_CONTENT);

        TextView label = new TextView(this);
        label.setText("服务器地址");
        label.setTextSize(14);
        label.setTypeface(Typeface.DEFAULT_BOLD);
        label.setTextColor(0xFF111827);
        LinearLayout.LayoutParams labelLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        labelLp.bottomMargin = dp(10);
        card.addView(label, labelLp);

        serverInput = new EditText(this);
        serverInput.setSingleLine(true);
        serverInput.setHint("请输入服务器地址");
        serverInput.setTextSize(15);
        serverInput.setTextColor(0xFF111827);
        serverInput.setHintTextColor(0xFF9CA3AF);
        serverInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        serverInput.setGravity(Gravity.CENTER_VERTICAL);
        serverInput.setPadding(dp(14), 0, dp(14), 0);
        GradientDrawable inputBg = new GradientDrawable();
        inputBg.setColor(0xFFF9FAFB);
        inputBg.setCornerRadius(dp(14));
        inputBg.setStroke(dp(1), 0xFFE5E7EB);
        serverInput.setBackground(inputBg);
        LinearLayout.LayoutParams inputLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        inputLp.bottomMargin = dp(10);
        card.addView(serverInput, inputLp);

        TextView helper = new TextView(this);
        helper.setText("仅支持安全的 HTTPS 连接");
        helper.setTextSize(13);
        helper.setTextColor(0xFF6B7280);
        LinearLayout.LayoutParams helperLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        helperLp.bottomMargin = dp(16);
        card.addView(helper, helperLp);

        configError = new TextView(this);
        configError.setTextColor(0xFFE5484D);
        configError.setTextSize(14);
        configError.setVisibility(View.GONE);
        LinearLayout.LayoutParams errLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        errLp.bottomMargin = dp(16);
        card.addView(configError, errLp);

        configSubmitBtn = new Button(this);
        configSubmitBtn.setText("连接服务器");
        configSubmitBtn.setTextColor(0xFFFFFFFF);
        configSubmitBtn.setTextSize(16);
        configSubmitBtn.setTypeface(Typeface.DEFAULT_BOLD);
        configSubmitBtn.setAllCaps(false);
        GradientDrawable btnBg = new GradientDrawable();
        btnBg.setColor(0xFF0A84FF);
        btnBg.setCornerRadius(dp(14));
        configSubmitBtn.setBackground(btnBg);
        configSubmitBtn.setMinimumHeight(dp(52));
        configSubmitBtn.setPadding(dp(16), 0, dp(16), 0);
        configSubmitBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onConnectClicked(); }
        });
        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        card.addView(configSubmitBtn, btnLp);

        configView.addView(card, cardLp);

        TextView footer = new TextView(this);
        footer.setText("配置仅保存在本机，可随时修改");
        footer.setTextSize(13);
        footer.setTextColor(0xFF6B7280);
        LinearLayout.LayoutParams footerLp = new LinearLayout.LayoutParams(
                innerWidth, ViewGroup.LayoutParams.WRAP_CONTENT);
        footerLp.topMargin = dp(18);
        configView.addView(footer, footerLp);

        root.addView(configView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void showConfigView() {
        if (configView == null) buildConfigView();
        boolean hasSaved = savedUrl != null && !savedUrl.isEmpty();
        configView.setVisibility(View.VISIBLE);
        web.setVisibility(View.GONE);
        if (progress != null) progress.setVisibility(View.GONE);
        if (configBack != null) configBack.setVisibility(hasSaved ? View.VISIBLE : View.GONE);
        if (configTitle != null) configTitle.setText(hasSaved ? "服务器配置" : "连接你的服务器");
        if (configDesc != null) {
            configDesc.setText(hasSaved
                    ? "查看当前连接的服务器，或修改地址后重新连接。"
                    : "连接本机 Agent 运行所在的服务，查看实时进度与状态。");
        }
        if (configSubmitBtn != null) configSubmitBtn.setText(hasSaved ? "保存并连接" : "连接服务器");
        configError.setText("");
        configError.setVisibility(View.GONE);
        serverInput.setText(savedUrl == null ? "" : savedUrl);
        serverInput.setSelection(serverInput.getText().length());
    }

    private void onConfigBack() {
        if (configView == null || configView.getVisibility() != View.VISIBLE) return;
        if (savedUrl != null && !savedUrl.isEmpty()) {
            hideConfigView();
        } else {
            finish();
        }
    }

    private void hideConfigView() {
        if (configView != null) configView.setVisibility(View.GONE);
        if (web != null) web.setVisibility(View.VISIBLE);
        if (progress != null) progress.setVisibility(View.GONE);
    }

    private void onConnectClicked() {
        String raw = serverInput.getText().toString();
        String normalized = normalizeServerUrl(raw);
        if (normalized == null) {
            configError.setText(validationFailureReason(raw));
            configError.setVisibility(View.VISIBLE);
            return;
        }
        String previous = savedUrl == null ? "" : savedUrl;
        prefs().edit().putString(KEY_SERVER_URL, normalized).apply();
        savedUrl = normalized;
        String current = web == null || web.getUrl() == null ? "" : web.getUrl();
        // 地址没变且当前 WebView 仍在该地址：直接返回原页面，不重载、不丢登录态。
        if (normalized.equals(previous) && current.startsWith(normalized)) {
            hideConfigView();
        } else {
            openWeb(normalized);
        }
    }

    private void openWeb(String url) {
        if (configView != null) configView.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        if (progress != null) progress.setVisibility(View.VISIBLE);
        sslMismatch = false;
        web.loadUrl(url);
    }

    private void onReconfigure() {
        if (web != null) web.stopLoading();
        // 保留已保存地址与 WebView（含登录态）；配置页可返回原页面。
        showConfigView();
    }

    private void onRetry() {
        if (savedUrl != null && !savedUrl.isEmpty()) {
            openWeb(savedUrl);
        } else {
            showConfigView();
        }
    }

    private int dp(int value) {
        return (int) (value * getResources().getDisplayMetrics().density + 0.5f);
    }

    private X509Certificate loadPinnedCert() {
        try (InputStream in = getAssets().open("server-cert.cer")) {
            return (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(in);
        } catch (Exception e) {
            return null;
        }
    }

    private boolean isPinned(SslCertificate sslCert) {
        if (sslCert == null || pinnedCert == null) return false;
        try {
            X509Certificate served = sslCert.getX509Certificate();
            if (served == null) return false;
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] a = md.digest(served.getEncoded());
            byte[] b = md.digest(pinnedCert.getEncoded());
            return MessageDigest.isEqual(a, b);
        } catch (Exception e) {
            return false;
        }
    }

    private class AndroidBridge {
        /** 离线 / 证书失败页：清除已保存地址并返回配置界面。 */
        @JavascriptInterface
        public void reconfigure() {
            runOnUiThread(new Runnable() {
                @Override public void run() { onReconfigure(); }
            });
        }

        /** 离线页：重新连接上次保存的服务器。 */
        @JavascriptInterface
        public void retry() {
            runOnUiThread(new Runnable() {
                @Override public void run() { onRetry(); }
            });
        }

        /**
         * App 优先统一登录：尝试用深链拉起统一账号 App。
         * 仅接受 authcenter://authorize?...（scheme/host 精确、大小写不敏感）；
         * 未安装 / 解析失败 / 异常返回 false，不抛异常、不记录 token。
         */
        @JavascriptInterface
        public boolean beginUnifiedAuth(String webUrl, String deepLink) {
            if (deepLink == null) return false;
            Uri target;
            try {
                target = Uri.parse(deepLink);
            } catch (Exception e) {
                return false;
            }
            String scheme = target.getScheme();
            String host = target.getHost();
            if (scheme == null || !scheme.equalsIgnoreCase("authcenter")) return false;
            if (host == null || !host.equalsIgnoreCase("authorize")) return false;
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, target);
                intent.addCategory(Intent.CATEGORY_BROWSABLE);
                startActivity(intent);
                return true;
            } catch (ActivityNotFoundException e) {
                return false;
            } catch (SecurityException e) {
                return false;
            } catch (Exception e) {
                return false;
            }
        }

        /** 自动更新开关：持久化到本机 SharedPreferences，默认开启。 */
        @JavascriptInterface
        public boolean setAutoUpdate(boolean enabled) {
            prefs().edit().putBoolean(KEY_AUTO_UPDATE, enabled).apply();
            return enabled;
        }

        /** 读取自动更新开关，缺省值为 true。 */
        @JavascriptInterface
        public boolean isAutoUpdateEnabled() {
            return prefs().getBoolean(KEY_AUTO_UPDATE, true);
        }

        /** 检查更新：切回主线程执行版本比对与提示，结果经 JS 回调回传。 */
        @JavascriptInterface
        public void checkUpdate() {
            runOnUiThread(new Runnable() {
                @Override public void run() { performUpdateCheck(); }
            });
        }
    }

    /**
     * 执行更新检查：读取当前版本与远端最新版本（扩展点，当前默认无更新源），
     * 版本比对后以 Toast 提示并把结果回调给页面 JS。
     */
    private void performUpdateCheck() {
        String currentVersion = getCurrentVersionName();
        String latest = fetchLatestVersion();
        boolean available = latest != null && compareVersions(latest, currentVersion) > 0;
        String message = available
                ? "发现新版本 v" + latest + "（当前 v" + currentVersion + "）"
                : "当前已是最新版本 v" + currentVersion;
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
        dispatchUpdateCheckResult(available ? "available" : "latest",
                currentVersion, available ? latest : currentVersion, message, available);
    }

    /**
     * 预留远端更新源接入点：未来可替换为读取远端 HTTPS 版本清单并返回最新版本号；
     * 当前不写死任何真实域名/外链，默认返回 null（视为无可用更新）。
     */
    private String fetchLatestVersion() {
        return null;
    }

    /**
     * 把更新检查结果注入 WebView：payload 含 status/available/currentVersion/
     * latestVersion/message，字符串经 JSONObject.quote 转义；注入失败不记录敏感信息。
     */
    private void dispatchUpdateCheckResult(String status, String currentVersion,
            String latestVersion, String message, boolean available) {
        if (web == null) return;
        try {
            String js = "window.__agentMonitorOnUpdateCheck && window.__agentMonitorOnUpdateCheck({"
                    + "\"status\":" + JSONObject.quote(status) + ","
                    + "\"available\":" + (available ? "true" : "false") + ","
                    + "\"currentVersion\":" + JSONObject.quote(currentVersion) + ","
                    + "\"latestVersion\":" + JSONObject.quote(latestVersion) + ","
                    + "\"message\":" + JSONObject.quote(message)
                    + "})";
            web.evaluateJavascript(js, null);
        } catch (Exception e) {
            // 注入失败不记录版本号/消息等内容，交由 JS 侧超时/回退处理。
        }
    }

    /**
     * 版本号比较：按 '.' 分段数字比较，缺段按 0；非法/空段按 0 处理。
     * 返回 -1（a<b）、0（相等）、1（a>b）。
     */
    static int compareVersions(String a, String b) {
        String[] aa = a == null ? new String[0] : a.split("\\.");
        String[] bb = b == null ? new String[0] : b.split("\\.");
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

    /** 读取当前 App 版本名；PackageManager 异常或为空时回退 "0.0.5"。 */
    private String getCurrentVersionName() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            String name = info == null ? null : info.versionName;
            if (name != null && !name.isEmpty()) return name;
        } catch (PackageManager.NameNotFoundException e) {
            // 回退默认版本号
        } catch (Exception e) {
            // 回退默认版本号
        }
        return "0.0.5";
    }

    @Override
    public void onBackPressed() {
        if (configView != null && configView.getVisibility() == View.VISIBLE) {
            if (savedUrl != null && !savedUrl.isEmpty()) {
                hideConfigView();
            } else {
                super.onBackPressed();
            }
            return;
        }
        if (web != null && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (web != null) {
            CookieManager.getInstance().flush();
            web.onPause();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
    }
}
