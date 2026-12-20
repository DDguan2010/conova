package com.conova.music;

import android.app.Activity;
import android.content.Intent;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "ConovaNative")
public class ConovaNativePlugin extends Plugin {
    private static volatile ConovaNativePlugin instance;
    private final ExecutorService executor = Executors.newFixedThreadPool(4);
    private NativeStateStore store;
    private boolean loggingIn;
    private QishuiLogin qishui;

    @Override public void load() { instance = this; store = new NativeStateStore(getContext()); }

    static void dispatchMediaAction(String action) {
        ConovaNativePlugin plugin = instance;
        if (plugin != null) plugin.notifyListeners("mediaControl", new JSObject().put("action", action));
    }

    static void dispatchMediaSeek(long position) {
        ConovaNativePlugin plugin = instance;
        if (plugin != null) plugin.notifyListeners("mediaControl", new JSObject().put("action", "seekto").put("seekTime", position / 1000d));
    }

    @PluginMethod public void request(PluginCall call) {
        executor.execute(() -> {
            HttpURLConnection connection = null;
            try {
                JSObject headers = call.getObject("headers", new JSObject());
                connection = NativeNetwork.connect(call.getString("url"), "api", headers.optString("Cookie", ""), null, false, call.getString("body"), headers.optString("Content-Type", ""), headers.optString("User-Agent", ""));
                int status = connection.getResponseCode();
                String data = NativeNetwork.read(status >= 400 ? connection.getErrorStream() : connection.getInputStream());
                JSArray cookies = new JSArray();
                for (Map.Entry<String, List<String>> entry : connection.getHeaderFields().entrySet()) {
                    if ("set-cookie".equalsIgnoreCase(entry.getKey())) for (String cookie : entry.getValue()) cookies.put(cookie);
                }
                call.resolve(new JSObject().put("status", status).put("data", data).put("setCookies", cookies));
            } catch (Exception error) { call.reject("暂时无法连接音乐平台，请检查网络后重试。"); }
            finally { if (connection != null) connection.disconnect(); }
        });
    }

    @PluginMethod public void openQishui(PluginCall call) {
        executor.execute(() -> {
            try {
                String source = NativeNetwork.read(getContext().getAssets().open("public/qishui-passport.js"));
                getActivity().runOnUiThread(() -> {
                    if (qishui != null) qishui.close();
                    try {
                        qishui = new QishuiLogin(getActivity());
                        qishui.start(call, source);
                    } catch (Exception error) { call.reject("无法启动汽水音乐登录。"); }
                });
            } catch (Exception error) { call.reject("无法加载汽水音乐组件。"); }
        });
    }

    @PluginMethod public void qishuiRequest(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (qishui != null && qishui.matches(call)) qishui.request(call);
            else QishuiLogin.cancel(call);
        });
    }

    @PluginMethod public void closeQishui(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (qishui != null && qishui.matches(call)) { qishui.close(); qishui = null; }
            call.resolve();
        });
    }

    @PluginMethod public void readState(PluginCall call) {
        executor.execute(() -> {
            try { String value = store.read(); JSObject result = new JSObject(); if (value != null) result.put("value", value); call.resolve(result); }
            catch (Exception error) { call.reject("无法读取本机登录数据。"); }
        });
    }

    @PluginMethod public void writeState(PluginCall call) {
        String value = call.getString("value");
        if (value == null) { call.reject("本机数据为空。"); return; }
        executor.execute(() -> {
            try { store.write(value); call.resolve(); }
            catch (Exception error) { call.reject("无法保存本机登录数据，请检查存储空间。"); }
        });
    }

    @PluginMethod public void registerAudio(PluginCall call) {
        try {
            JSArray values = call.getArray("backups", new JSArray());
            List<String> backups = new ArrayList<>();
            for (int index = 0; index < values.length(); index++) if (values.opt(index) instanceof String) backups.add(values.getString(index));
            JSObject encryption = call.getObject("encryption");
            String key = null;
            if (encryption != null) {
                if (!"cenc".equals(encryption.optString("scheme"))) throw new Exception("不支持的加密格式。");
                key = encryption.optString("key");
            }
            String path = NativeMedia.register(call.getString("url"), "", backups, call.getString("provider", "bilibili"), key);
            call.resolve(new JSObject().put("url", path));
        }
        catch (Exception error) { call.reject("音频地址无效。"); }
    }

    @PluginMethod public void updateMedia(PluginCall call) {
        ConovaPlaybackService.update(getContext(), call.getString("title", "Conova"), call.getString("artist", ""), call.getDouble("duration", 0d).longValue() * 1000L, call.getDouble("position", 0d).longValue() * 1000L, call.getBoolean("playing", false));
        call.resolve();
    }

    @PluginMethod public void clearMedia(PluginCall call) {
        NativeMedia.clear(call.getString("provider", "bilibili"));
        if (call.getBoolean("stop", true)) ConovaPlaybackService.stop(getContext());
        call.resolve();
    }

    @PluginMethod public void login(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (loggingIn) { call.resolve(new JSObject().put("cancelled", true)); return; }
            loggingIn = true;
            startActivityForResult(call, new Intent(getContext(), MusicLoginActivity.class).putExtra("provider", call.getString("provider", "bilibili")), "loginResult");
        });
    }

    @ActivityCallback private void loginResult(PluginCall call, ActivityResult result) {
        loggingIn = false;
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) { call.resolve(new JSObject().put("cancelled", true)); return; }
        call.resolve(new JSObject().put("cookies", result.getData().getStringExtra("cookies")));
    }

    @PluginMethod public void clearLogin(PluginCall call) {
        getActivity().runOnUiThread(() -> MusicLoginActivity.clearBrowser(call.getString("provider", "bilibili"), call::resolve));
    }

    @Override protected void handleOnDestroy() {
        if (qishui != null) qishui.close();
        if (instance == this) instance = null;
        executor.shutdownNow();
        NativeMedia.clear();
    }
}
