package com.agentmonitor.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.SharedPreferences;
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
 * 离线 / 证书失败页可通过 JS bridge 重新配置服务器。
 */
public class MainActivity extends Activity {

    private static final String PREFS_NAME = "agent_monitor_prefs";
    private static final String KEY_SERVER_URL = "server_url";

    private FrameLayout root;
    private WebView web;
    private ProgressBar progress;
    private LinearLayout configView;
    private EditText serverInput;
    private TextView configError;
    private X509Certificate pinnedCert;
    private String savedUrl;
    private boolean sslMismatch;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        applyChrome();

        pinnedCert = loadPinnedCert();

        root = new FrameLayout(this);
        root.setBackgroundColor(0xFF0B1118);

        web = new WebView(this);
        web.setBackgroundColor(0xFF0B1118);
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

        savedUrl = prefs().getString(KEY_SERVER_URL, "");
        if (savedUrl != null && !savedUrl.isEmpty()) {
            openWeb(savedUrl);
        } else {
            showConfigView();
        }
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
    }

    private void applyChrome() {
        Window w = getWindow();
        w.setStatusBarColor(0xFF0B1118);
        w.setNavigationBarColor(0xFF0E161F);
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
        configView.setBackgroundColor(0xFFF5F7FA);
        int pad = dp(24);
        configView.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("连接 Agent 监控服务器");
        title.setTextSize(22);
        title.setTextColor(0xFF1B2733);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        titleLp.bottomMargin = dp(10);
        configView.addView(title, titleLp);

        TextView desc = new TextView(this);
        desc.setText("输入服务器域名或 IP（可带路径），仅支持 https。地址保存在本机，下次启动自动连接。");
        desc.setTextSize(14);
        desc.setTextColor(0xFF5A6B7B);
        LinearLayout.LayoutParams descLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        descLp.bottomMargin = dp(18);
        configView.addView(desc, descLp);

        serverInput = new EditText(this);
        serverInput.setSingleLine(true);
        serverInput.setHint("例如 https://你的服务器/monitor/");
        serverInput.setTextSize(16);
        serverInput.setTextColor(0xFF1B2733);
        serverInput.setHintTextColor(0xFF8A9AAB);
        serverInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        serverInput.setPadding(dp(4), dp(10), dp(4), dp(10));
        LinearLayout.LayoutParams inputLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        inputLp.bottomMargin = dp(10);
        configView.addView(serverInput, inputLp);

        configError = new TextView(this);
        configError.setTextColor(0xFFC0392B);
        configError.setTextSize(14);
        configError.setVisibility(View.GONE);
        LinearLayout.LayoutParams errLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        errLp.bottomMargin = dp(18);
        configView.addView(configError, errLp);

        Button btn = new Button(this);
        btn.setText("连接服务器");
        btn.setTextColor(0xFFFFFFFF);
        btn.setTextSize(16);
        btn.setAllCaps(false);
        btn.setBackgroundColor(0xFF2563EB);
        btn.setPadding(dp(12), dp(12), dp(12), dp(12));
        btn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onConnectClicked(); }
        });
        configView.addView(btn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(configView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void showConfigView() {
        if (configView == null) buildConfigView();
        configView.setVisibility(View.VISIBLE);
        web.setVisibility(View.GONE);
        if (progress != null) progress.setVisibility(View.GONE);
        configError.setText("");
        configError.setVisibility(View.GONE);
        serverInput.setText(savedUrl == null ? "" : savedUrl);
        serverInput.setSelection(serverInput.getText().length());
    }

    private void onConnectClicked() {
        String raw = serverInput.getText().toString();
        String normalized = normalizeServerUrl(raw);
        if (normalized == null) {
            configError.setText(validationFailureReason(raw));
            configError.setVisibility(View.VISIBLE);
            return;
        }
        prefs().edit().putString(KEY_SERVER_URL, normalized).apply();
        savedUrl = normalized;
        openWeb(normalized);
    }

    private void openWeb(String url) {
        if (configView != null) configView.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        if (progress != null) progress.setVisibility(View.VISIBLE);
        sslMismatch = false;
        web.loadUrl(url);
    }

    private void onReconfigure() {
        web.stopLoading();
        prefs().edit().remove(KEY_SERVER_URL).apply();
        savedUrl = "";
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
    }

    @Override
    public void onBackPressed() {
        if (configView != null && configView.getVisibility() == View.VISIBLE) {
            super.onBackPressed();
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
