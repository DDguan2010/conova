package com.conova.music;

import android.app.Activity;
import android.app.Dialog;
import android.os.Handler;
import android.os.Looper;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.webkit.ProfileStore;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.UUID;
import org.json.JSONObject;

// A separate WebView for one Passport attempt. It has no JavascriptInterface,
// Capacitor bridge, file access or ability to navigate the main app.
final class QishuiLogin {
    private static final String BASE = "https://api.qishui.com/";
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final String id = UUID.randomUUID().toString();
    private final boolean isolated = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE);
    private final WebView view;
    private final CookieManager cookies;
    private final Dialog dialog;
    private boolean closed;
    private PluginCall pending;

    QishuiLogin(Activity activity) {
        view = new WebView(activity);
        if (isolated) {
            WebViewCompat.setProfile(view, id);
            cookies = WebViewCompat.getProfile(view).getCookieManager();
        } else {
            cookies = CookieManager.getInstance();
            MusicLoginActivity.clearBrowser("qishui", () -> {});
        }
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(view, true);
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setDomStorageEnabled(true);
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setAllowContentAccess(false);
        view.getSettings().setDefaultTextEncodingName("UTF-8");
        view.getSettings().setUserAgentString(NativeNetwork.USER_AGENT);
        dialog = new Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar);
        dialog.setContentView(view);
        dialog.setOnCancelListener(ignored -> close());
        ui.postDelayed(this::close, 600000);
    }

    boolean matches(PluginCall call) { return id.equals(call.getString("id")); }

    void start(PluginCall call, String source) {
        pending = call;
        ui.postDelayed(() -> timeout(call), 20000);
        view.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) {
                return request.isForMainFrame();
            }
            @Override public void onPageFinished(WebView web, String url) {
                if (pending != call || closed || !BASE.equals(url)) return;
                web.evaluateJavascript(source + "\n;typeof window.conovaPassport === 'function'", ok -> {
                    if (pending != call) return;
                    if (!"true".equals(ok)) { timeout(call); return; }
                    pending = null;
                    call.resolve(new JSObject().put("id", id));
                });
            }
        });
        view.loadDataWithBaseURL(BASE, "<!doctype html><meta charset=utf-8><body></body>", "text/html", "UTF-8", BASE);
    }

    void request(PluginCall call) {
        if (closed) { cancel(call); return; }
        JSObject input = call.getObject("input");
        if (pending != null || !BASE.equals(view.getUrl()) || input == null || !input.optString("address").startsWith(BASE)) {
            call.reject("汽水音乐登录请求无效。");
            return;
        }
        pending = call;
        ui.postDelayed(() -> timeout(call), 75000);
        String script = "window.conovaResult=null;window.conovaPassport(JSON.parse(" + JSONObject.quote(input.toString())
            + ")).then(r=>window.conovaResult=r,()=>window.conovaResult={failed:true});void 0";
        view.evaluateJavascript(script, ignored -> readResult(call));
    }

    private void readResult(PluginCall call) {
        if (closed || pending != call) return;
        view.evaluateJavascript("window.conovaResult", value -> {
            if (closed || pending != call) return;
            if (value == null || "null".equals(value)) {
                ui.postDelayed(() -> readResult(call), 100);
                return;
            }
            try {
                JSObject reply = new JSObject(value);
                if (reply.optBoolean("failed")) { timeout(call); return; }
                if (reply.optBoolean("verifying")) {
                    if (!dialog.isShowing()) dialog.show();
                } else if (dialog.isShowing()) dialog.hide();
                JSArray pairs = new JSArray();
                String cookie = cookies.getCookie(BASE);
                if (cookie != null) for (String pair : cookie.split(";\\s*")) pairs.put(pair);
                pending = null;
                call.resolve(reply.put("cookies", pairs));
            } catch (Exception error) { timeout(call); }
        });
    }

    private void timeout(PluginCall call) {
        if (pending != call) return;
        pending = null;
        call.reject("汽水音乐登录暂时不可用。");
    }

    static void cancel(PluginCall call) {
        call.resolve(new JSObject().put("cancelled", true));
    }

    void close() {
        if (closed) return;
        closed = true;
        ui.removeCallbacksAndMessages(null);
        if (pending != null) { cancel(pending); pending = null; }
        dialog.dismiss();
        if (view.getParent() instanceof ViewGroup group) group.removeView(view);
        view.stopLoading();
        view.destroy();
        if (isolated) {
            cookies.removeAllCookies(null);
            try { ProfileStore.getInstance().deleteProfile(id); } catch (IllegalStateException ignored) {}
        } else MusicLoginActivity.clearBrowser("qishui", () -> {});
    }
}
