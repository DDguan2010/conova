package com.conova.music;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import java.net.URI;

// The official login page has its own WebView and no Capacitor/JS interfaces.
public class MusicLoginActivity extends AppCompatActivity {
    private String domain, origin, credential;
    private WebView webView;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable poll = new Runnable() {
        @Override public void run() { if (!finishIfLoggedIn()) handler.postDelayed(this, 1500); }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        webView = new WebView(this);
        webView.setBackgroundColor(android.graphics.Color.BLACK);
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.getSettings().setAllowFileAccess(false);
        webView.getSettings().setAllowContentAccess(false);
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        String provider = getIntent().getStringExtra("provider");
        final String page;
        if ("qq".equals(provider)) {
            domain = "qq.com";
            origin = "https://y.qq.com/";
            credential = "(?:qqmusic_key|qm_keyst)";
            page = origin + "n/ryqq/profile";
            cookies.setAcceptThirdPartyCookies(webView, true);
            webView.getSettings().setUserAgentString(NativeNetwork.USER_AGENT);
            webView.getSettings().setUseWideViewPort(true);
            webView.getSettings().setLoadWithOverviewMode(true);
        } else if ("netease".equals(provider)) {
            domain = "163.com";
            origin = "https://music.163.com/";
            credential = "MUSIC_U";
            page = origin + "#/login";
            webView.getSettings().setUserAgentString(NativeNetwork.USER_AGENT);
            webView.getSettings().setUseWideViewPort(true);
            webView.getSettings().setLoadWithOverviewMode(true);
        } else {
            domain = "bilibili.com";
            origin = "https://www.bilibili.com/";
            credential = "SESSDATA";
            page = "https://passport.bilibili.com/h5-app/passport/login";
        }
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) { return request.isForMainFrame() && !official(request.getUrl().toString()); }
            @Override public void onPageFinished(WebView view, String url) { finishIfLoggedIn(); }
        });
        setContentView(webView);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() { setResult(Activity.RESULT_CANCELED); finish(); }
        });
        clearBrowser(provider, () -> {
            if (!isFinishing() && !isDestroyed()) {
                webView.loadUrl(page);
                handler.postDelayed(poll, 1500);
            }
        });
    }

    // No account relies on the browser cookie jar after login. Remove cookies
    // for the chosen site's hosts only, leaving other providers untouched.
    static void clearBrowser(String provider, Runnable done) {
        String[] hosts;
        if ("qq".equals(provider)) hosts = new String[]{"y.qq.com", "xui.ptlogin2.qq.com", "graph.qq.com"};
        else if ("qishui".equals(provider)) hosts = new String[]{"api.qishui.com"};
        else if ("netease".equals(provider)) hosts = new String[]{"music.163.com", "dl.reg.163.com"};
        else if ("bilibili".equals(provider)) hosts = new String[]{"www.bilibili.com", "passport.bilibili.com"};
        else { done.run(); return; }
        CookieManager jar = CookieManager.getInstance();
        for (String host : hosts) {
            String address = "https://" + host + "/";
            String cookies = jar.getCookie(address);
            if (cookies == null) continue;
            for (String pair : cookies.split(";")) {
                String name = pair.split("=", 2)[0].trim();
                if (name.isEmpty()) continue;
                String expired = name + "=; Max-Age=0; Path=/; Secure";
                jar.setCookie(address, expired);
                jar.setCookie(address, expired + "; Domain=." + host.substring(host.lastIndexOf('.', host.lastIndexOf('.') - 1) + 1));
            }
        }
        jar.flush();
        done.run();
    }

    private boolean official(String value) {
        try { URI uri = new URI(value); String host = uri.getHost(); return "https".equals(uri.getScheme()) && host != null && (host.equals(domain) || host.endsWith("." + domain)); }
        catch (Exception ignored) { return false; }
    }

    private boolean finishIfLoggedIn() {
        if (isFinishing()) return true;
        String cookies = CookieManager.getInstance().getCookie(origin);
        if (cookies == null || !java.util.regex.Pattern.compile("(?:^|;\\s*)" + credential + "=[^;]+").matcher(cookies).find()) return false;
        if (domain.equals("qq.com") && !java.util.regex.Pattern.compile("(?:^|;\\s*)(?:wxuin|uin|qqmusic_uin)=o?[0-9]+").matcher(cookies).find()) return false;
        CookieManager.getInstance().flush();
        setResult(Activity.RESULT_OK, new Intent().putExtra("cookies", cookies));
        finish();
        return true;
    }

    @Override protected void onResume() { super.onResume(); handler.removeCallbacks(poll); handler.postDelayed(poll, 1500); }
    @Override protected void onPause() { handler.removeCallbacks(poll); super.onPause(); }
    @Override protected void onDestroy() { handler.removeCallbacksAndMessages(null); if (webView != null) { webView.stopLoading(); webView.destroy(); } super.onDestroy(); }
}
