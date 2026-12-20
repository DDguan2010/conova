package com.conova.music;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

final class NativeMedia {
    interface Opener {
        HttpURLConnection open(String url, String kind, String cookie, String range, boolean head) throws IOException;
    }
    private static final Map<String, Ticket> tickets = new ConcurrentHashMap<>();
    private static final long DECRYPTED_LIMIT = 48L * 1024 * 1024;
    private static final class Ticket {
        final List<String> urls;
        final String cookie, provider;
        final byte[] key;
        final Object loadLock = new Object();
        volatile String preferred;
        volatile byte[] decrypted;
        volatile long lastUsed;
        final long expires = System.currentTimeMillis() + 2 * 3600000L;
        Ticket(List<String> urls, String cookie, String provider, byte[] key) {
            this.provider = provider;
            this.urls = urls;
            this.preferred = urls.get(0);
            this.cookie = cookie;
            this.key = key;
        }
        byte[] load(Opener opener) throws IOException {
            byte[] cached = decrypted;
            if (cached != null) { lastUsed = System.currentTimeMillis(); return cached; }
            synchronized (loadLock) {
                if (decrypted != null) { lastUsed = System.currentTimeMillis(); return decrypted; }
                List<String> ordered = new ArrayList<>(urls);
                String first = preferred;
                ordered.remove(first);
                ordered.add(0, first);
                Exception failure = null;
                for (String url : ordered) {
                    HttpURLConnection connection = null;
                    try {
                        connection = opener.open(url, "audio", cookie, null, false);
                        int status = connection.getResponseCode();
                        if (status != 200) { connection.disconnect(); continue; }
                        byte[] encrypted = readAll(connection.getInputStream(), 64 * 1024 * 1024);
                        connection.disconnect();
                        byte[] plain = CencAudio.decrypt(encrypted, key);
                        synchronized (tickets) {
                            long totalBytes = 0;
                            for (Ticket other : tickets.values()) if (other != this && other.decrypted != null) totalBytes += other.decrypted.length;
                            if (totalBytes + plain.length > DECRYPTED_LIMIT) {
                                List<Ticket> cachedTickets = new ArrayList<>();
                                for (Ticket other : tickets.values()) if (other != this && other.decrypted != null) cachedTickets.add(other);
                                Collections.sort(cachedTickets, new Comparator<Ticket>() {
                                    @Override public int compare(Ticket left, Ticket right) { return Long.compare(left.lastUsed, right.lastUsed); }
                                });
                                for (Ticket other : cachedTickets) {
                                    totalBytes -= other.decrypted.length;
                                    other.decrypted = null;
                                    if (totalBytes + plain.length <= DECRYPTED_LIMIT) break;
                                }
                            }
                            decrypted = plain;
                            lastUsed = System.currentTimeMillis();
                        }
                        preferred = url;
                        return plain;
                    } catch (Exception error) {
                        failure = error;
                        if (connection != null) { try { connection.disconnect(); } catch (Exception ignored) {} }
                    }
                }
                throw failure instanceof IOException ? (IOException) failure : new IOException("音频解密失败。");
            }
        }
    }

    static String register(String url, String cookie) throws IOException {
        return register(url, cookie, Collections.emptyList());
    }

    static String register(String url, String cookie, List<String> backups) throws IOException {
        return register(url, cookie, backups, "bilibili", null);
    }

    static String register(String url, String cookie, List<String> backups, String provider) throws IOException {
        return register(url, cookie, backups, provider, null);
    }

    static String register(String url, String cookie, List<String> backups, String provider, String encryptionKey) throws IOException {
        LinkedHashSet<String> urls = new LinkedHashSet<>();
        if (NativeNetwork.allowed(url, "audio")) urls.add(url);
        for (String backup : backups) if (NativeNetwork.allowed(backup, "audio")) urls.add(backup);
        if (urls.isEmpty()) throw new IOException("音频地址无效。");
        byte[] key = encryptionKey == null ? null : CencAudio.parseKey(encryptionKey);
        for (Map.Entry<String, Ticket> entry : tickets.entrySet()) if (entry.getValue().expires < System.currentTimeMillis()) tickets.remove(entry.getKey());
        if (tickets.size() >= 128) {
            String oldest = null;
            long earliest = Long.MAX_VALUE;
            for (Map.Entry<String, Ticket> entry : tickets.entrySet()) if (entry.getValue().expires < earliest) { oldest = entry.getKey(); earliest = entry.getValue().expires; }
            if (oldest != null) tickets.remove(oldest);
        }
        String id = UUID.randomUUID().toString();
        tickets.put(id, new Ticket(new ArrayList<>(urls), cookie, provider, key));
        return "/__conova/audio/" + id;
    }

    static void clear() { tickets.clear(); }

    static void clear(String provider) {
        for (Map.Entry<String, Ticket> entry : tickets.entrySet()) {
            if (entry.getValue().provider.equals(provider)) tickets.remove(entry.getKey());
        }
    }

    static WebResourceResponse intercept(WebResourceRequest request) {
        return intercept(request, NativeNetwork::open);
    }

    static WebResourceResponse intercept(WebResourceRequest request, Opener opener) {
        Uri uri = request.getUrl();
        if (!"https".equals(uri.getScheme()) || !"localhost".equals(uri.getHost()) || !uri.getPath().startsWith("/__conova/")) return null;
        if (!"GET".equals(request.getMethod()) && !"HEAD".equals(request.getMethod())) return error(405, "Method Not Allowed");
        try {
            String url, cookie = "", kind;
            Ticket audioTicket = null;
            if (uri.getPath().startsWith("/__conova/audio/")) {
                Ticket ticket = tickets.get(uri.getLastPathSegment());
                if (ticket == null || ticket.expires < System.currentTimeMillis()) return error(410, "Gone");
                audioTicket = ticket;
                url = ticket.preferred; cookie = ticket.cookie; kind = "audio";
            } else if (uri.getPath().equals("/__conova/image")) {
                url = uri.getQueryParameter("url"); kind = "image";
            } else return error(404, "Not Found");
            String range = null;
            for (Map.Entry<String, String> entry : request.getRequestHeaders().entrySet()) if (entry.getKey().equalsIgnoreCase("Range")) range = entry.getValue();
            if ("audio".equals(kind)) range = NativeNetwork.audioRange(range);
            boolean head = "HEAD".equals(request.getMethod());
            if (!NativeNetwork.allowed(url, kind)) return error(400, "Bad Request");
            if (audioTicket != null && audioTicket.key != null) return decryptedResponse(audioTicket, range, head, opener);
            final HttpURLConnection connection = audioTicket == null ? opener.open(url, kind, cookie, range, head) : openAudio(audioTicket, range, head, opener);
            int status = connection.getResponseCode();
            if (status != 200 && status != 206 && status != 416) { connection.disconnect(); return error(502, "Bad Gateway"); }
            String type = connection.getContentType();
            if (type == null) type = "audio".equals(kind) ? "audio/mp4" : "application/octet-stream";
            if (kind.equals("image") && !type.startsWith("image/")) { connection.disconnect(); return error(502, "Bad Gateway"); }
            Map<String, String> headers = new HashMap<>();
            for (String header : new String[]{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"}) {
                String value = connection.getHeaderField(header);
                if (value != null) headers.put(header, value);
            }
            headers.put("Cache-Control", kind.equals("image") ? "private, max-age=86400" : "no-store");
            headers.put("Access-Control-Allow-Origin", "https://localhost");
            headers.put("X-Content-Type-Options", "nosniff");
            if (status == 416) headers.put("Content-Length", "0");
            InputStream body;
            if (head || status == 416) { connection.disconnect(); body = new ByteArrayInputStream(new byte[0]); }
            else if (kind.equals("audio")) body = MediaInputStream.open(connection);
            else body = new FilterInputStream(connection.getInputStream()) {
                @Override public void close() throws IOException { try { super.close(); } finally { connection.disconnect(); } }
            };
            return new WebResourceResponse(type.split(";")[0], null, status, status == 206 ? "Partial Content" : status == 416 ? "Range Not Satisfiable" : "OK", headers, body);
        } catch (Exception error) { return error(502, "Bad Gateway"); }
    }

    private static HttpURLConnection openAudio(Ticket ticket, String range, boolean head, Opener opener) throws IOException {
        List<String> urls = new ArrayList<>(ticket.urls);
        String preferred = ticket.preferred;
        urls.remove(preferred);
        urls.add(0, preferred);
        HttpURLConnection fullResponse = null;
        String fullUrl = null;
        for (String url : urls) {
            HttpURLConnection connection = null;
            try {
                connection = opener.open(url, "audio", ticket.cookie, range, head);
                int status = connection.getResponseCode();
                if (status == 206 || status == 416 || (status == 200 && (range == null || head))) {
                    if (fullResponse != null) fullResponse.disconnect();
                    ticket.preferred = url; return connection;
                }
                if (status == 200 && fullResponse == null) { fullResponse = connection; fullUrl = url; connection = null; }
            } catch (IOException ignored) {
                // A CDN timeout or rejected redirect must not discard its backups.
            }
            if (connection != null) connection.disconnect();
        }
        if (fullResponse != null) { ticket.preferred = fullUrl; return fullResponse; }
        throw new IOException("所有音频节点均暂时不可用。");
    }

    private static byte[] readAll(InputStream input, int limit) throws IOException {
        try (InputStream stream = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count = stream.read(buffer)) != -1) {
                if (output.size() + count > limit) throw new IOException("音频文件过大。");
                output.write(buffer, 0, count);
            }
            return output.toByteArray();
        }
    }

    private static long[] parseRange(String value, long total) {
        if (value == null) return new long[]{0, Math.max(0, total - 1)};
        if (value.startsWith("bytes=-")) {
            try {
                long suffix = Long.parseLong(value.substring(7));
                if (suffix <= 0 || total <= 0) return null;
                return new long[]{Math.max(0, total - suffix), total - 1};
            } catch (NumberFormatException ignored) { return null; }
        }
        if (!value.matches("bytes=\\d{1,20}-\\d{0,20}")) return null;
        String[] parts = value.substring(6).split("-", -1);
        try {
            long start = Long.parseLong(parts[0]);
            if (start < 0 || start >= total) return null;
            long end = total - 1;
            if (!parts[1].isEmpty()) {
                long requested = Long.parseLong(parts[1]);
                if (requested < start) return null;
                end = Math.min(requested, total - 1);
            }
            return new long[]{start, end};
        } catch (NumberFormatException ignored) { return null; }
    }

    private static WebResourceResponse decryptedResponse(Ticket ticket, String range, boolean head, Opener opener) throws IOException {
        byte[] audio = ticket.load(opener);
        long total = audio.length;
        long start = 0, end = Math.max(0, total - 1);
        int status = 200;
        String contentRange = null;
        if (range != null) {
            long[] bounds = parseRange(range, total);
            if (bounds == null) {
                Map<String, String> headers = new HashMap<>();
                headers.put("Content-Range", "bytes */" + total);
                headers.put("Content-Length", "0");
                headers.put("Cache-Control", "no-store");
                headers.put("Access-Control-Allow-Origin", "https://localhost");
                headers.put("X-Content-Type-Options", "nosniff");
                return new WebResourceResponse("text/plain", null, 416, "Range Not Satisfiable", headers, new ByteArrayInputStream(new byte[0]));
            }
            start = bounds[0];
            end = bounds[1];
            status = 206;
            contentRange = "bytes " + start + "-" + end + "/" + total;
        }
        long length = total == 0 ? 0 : end - start + 1;
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Type", "audio/mp4");
        headers.put("Content-Length", Long.toString(length));
        headers.put("Accept-Ranges", "bytes");
        if (contentRange != null) headers.put("Content-Range", contentRange);
        headers.put("Cache-Control", "no-store");
        headers.put("Access-Control-Allow-Origin", "https://localhost");
        headers.put("X-Content-Type-Options", "nosniff");
        String reason = status == 206 ? "Partial Content" : "OK";
        if (head) return new WebResourceResponse("audio/mp4", null, status, reason, headers, new ByteArrayInputStream(new byte[0]));
        int offset = (int) Math.min(start, total);
        int size = (int) Math.min(length, total - offset);
        InputStream body = new MediaInputStream(new ByteArrayInputStream(audio, offset, size), start, total, new Runnable() {
            @Override public void run() {}
        });
        return new WebResourceResponse("audio/mp4", null, status, reason, headers, body);
    }

    private static WebResourceResponse error(int status, String reason) {
        return new WebResourceResponse("text/plain", "UTF-8", status, reason, java.util.Collections.singletonMap("Cache-Control", "no-store"), new ByteArrayInputStream(reason.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
    }
}
