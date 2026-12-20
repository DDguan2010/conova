package com.conova.music;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

final class NativeNetwork {
    static final long AUDIO_CHUNK_SIZE = 2 * 1024 * 1024;
    static final String USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36";

    static boolean allowed(String value, String kind) {
        try {
            URI uri = new URI(value);
            if (uri.getUserInfo() != null || uri.getHost() == null) return false;
            if ("audio".equals(kind)) return "https".equals(uri.getScheme()) || "http".equals(uri.getScheme());
            if (!"https".equals(uri.getScheme())) return false;
            int port = uri.getPort();
            if (port != -1 && port != 443) return false;
            String host = uri.getHost();
            if (host == null) return false;
            host = host.toLowerCase(java.util.Locale.ROOT);
            if ("api".equals(kind)) return host.equals("api.bilibili.com") || host.equals("passport.bilibili.com")
                || host.equals("api.qishui.com") || host.equals("beta-luna.douyin.com")
                || host.equals("music.163.com") || host.equals("c.y.qq.com") || host.equals("u.y.qq.com");
            String[] hosts = new String[]{"hdslb.com", "biliimg.com", "douyinpic.com", "byteimg.com", "douyin.com", "qishui.com", "music.126.net", "gtimg.cn", "gtimg.com"};
            for (String suffix : hosts) if (host.equals(suffix) || host.endsWith("." + suffix)) return true;
        } catch (Exception ignored) {}
        return false;
    }

    static HttpURLConnection open(String address, String kind, String cookie, String range, boolean head) throws IOException {
        return connect(address, kind, cookie, range, head, null, null);
    }

    static HttpURLConnection connect(String address, String kind, String cookie, String range, boolean head, String body, String contentType) throws IOException {
        return connect(address, kind, cookie, range, head, body, contentType, "");
    }

    static HttpURLConnection connect(String address, String kind, String cookie, String range, boolean head, String body, String contentType, String userAgent) throws IOException {
        for (int redirect = 0; redirect <= 3; redirect++) {
            if (!allowed(address, kind)) throw new IOException("不支持的地址。");
            HttpURLConnection connection = (HttpURLConnection) new URL(address).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(18000);
            connection.setReadTimeout("audio".equals(kind) ? 45000 : 18000);
            connection.setRequestMethod(body != null ? "POST" : head ? "HEAD" : "GET");
            String selectedAgent = userAgent != null && !userAgent.isEmpty() && userAgent.length() <= 256 && !userAgent.contains("\r") && !userAgent.contains("\n") ? userAgent : USER_AGENT;
            connection.setRequestProperty("User-Agent", selectedAgent);
            String host = connection.getURL().getHost();
            if (host.endsWith(".qq.com") || host.endsWith(".gtimg.cn") || host.endsWith(".gtimg.com")) connection.setRequestProperty("Referer", "https://y.qq.com/");
            else if (host.equals("music.163.com") || host.endsWith(".126.net")) connection.setRequestProperty("Referer", "https://music.163.com/");
            else if (host.endsWith(".qishui.com") || host.endsWith(".douyin.com") || host.endsWith(".douyinvod.com") || host.endsWith(".douyinpic.com") || host.endsWith(".byteimg.com")) connection.setRequestProperty("Referer", "https://www.qishui.com/");
            else connection.setRequestProperty("Referer", "https://www.bilibili.com/");
            connection.setRequestProperty("Accept-Encoding", "identity");
            if ("api".equals(kind) && !host.equals("beta-luna.douyin.com") && cookie != null && !cookie.isEmpty() && !cookie.contains("\r") && !cookie.contains("\n")) connection.setRequestProperty("Cookie", cookie);
            if (range != null && range.matches("bytes=(?:[0-9]{1,20}-[0-9]{0,20}|-[0-9]{1,20})")) connection.setRequestProperty("Range", range);
            if (body != null) {
                if (!"api".equals(kind) || body.length() > 65536 || !("application/json".equals(contentType) || "application/x-www-form-urlencoded".equals(contentType)))
                    throw new IOException("无效的请求。");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", contentType);
                try (OutputStream stream = connection.getOutputStream()) { stream.write(body.getBytes(StandardCharsets.UTF_8)); }
            }
            int status = connection.getResponseCode();
            if (status != 301 && status != 302 && status != 303 && status != 307 && status != 308) return connection;
            String location = connection.getHeaderField("Location");
            connection.disconnect();
            if ("api".equals(kind) || location == null) throw new IOException("无效的重定向。");
            address = new URL(new URL(address), location).toString();
        }
        throw new IOException("重定向次数过多。");
    }

    static String audioRange(String value) {
        if (value == null || !value.matches("bytes=(?:[0-9]{1,20}-[0-9]{0,20}|-[0-9]{1,20})")) return null;
        if (value.startsWith("bytes=-")) return value;
        try {
            String[] parts = value.substring(6).split("-", -1);
            java.math.BigInteger start = new java.math.BigInteger(parts[0]);
            java.math.BigInteger limit = start.add(java.math.BigInteger.valueOf(AUDIO_CHUNK_SIZE - 1));
            java.math.BigInteger end = parts[1].isEmpty() ? limit : new java.math.BigInteger(parts[1]);
            return "bytes=" + start + "-" + end.min(limit);
        } catch (NumberFormatException ignored) { return null; }
    }

    static String read(InputStream input) throws IOException {
        if (input == null) return "";
        try (InputStream stream = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = stream.read(buffer)) != -1) {
                if (output.size() + count > 12 * 1024 * 1024) throw new IOException("平台返回的数据过大。");
                output.write(buffer, 0, count);
            }
            return output.toString("UTF-8");
        }
    }
}
