package io.vachanam.tab;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Settings;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.*;
import java.util.concurrent.*;

/**
 * The tablet's side of the connection: a tiny web server the laptop calls. A laptop must type the
 * number shown here once; after that it holds a long random token.
 */
final class Hub {
    static final int PORT = 47812;
    static final int KEY = 1;

    interface Listener { void changed(); }

    private static Hub one;
    static synchronized Hub get(Context c) {
        if (one == null) { one = new Hub(c.getApplicationContext()); one.start(); }
        return one;
    }

    private final SecureRandom random = new SecureRandom();
    private final SharedPreferences prefs;
    private final String id, name;
    private volatile String token;
    private volatile String code;
    private int wrong;
    volatile boolean sharing;
    volatile Runnable needKeyFrame;
    volatile Listener listener;
    private final List<Viewer> viewers = new CopyOnWriteArrayList<>();
    private final ExecutorService pool = Executors.newCachedThreadPool();

    private static final class Viewer {
        final BlockingQueue<byte[]> queue = new ArrayBlockingQueue<>(45);
        /** After falling behind, wait for a whole picture before sending changes again. */
        boolean waiting = true;
    }

    private Hub(Context c) {
        prefs = c.getSharedPreferences("hub", Context.MODE_PRIVATE);
        id = keep("id"); token = keep("token");
        String n = Build.VERSION.SDK_INT >= 25 ? Settings.Global.getString(c.getContentResolver(), Settings.Global.DEVICE_NAME) : null;
        name = n == null || n.isEmpty() ? Build.MODEL : n;
        newCode();
    }
    private String keep(String k) {
        String v = prefs.getString(k, null);
        if (v == null) {
            byte[] b = new byte[24]; random.nextBytes(b);
            StringBuilder s = new StringBuilder(); for (byte x : b) s.append(String.format("%02x", x));
            v = s.toString(); prefs.edit().putString(k, v).apply();
        }
        return v;
    }
    private void newCode() { code = String.format(Locale.US, "%04d", random.nextInt(10000)); wrong = 0; }

    String code() { return code; }
    boolean paired() { return prefs.getBoolean("paired", false); }
    int watching() { return viewers.size(); }
    private void tell() { Listener l = listener; if (l != null) l.changed(); }

    private void start() {
        Thread t = new Thread(() -> {
            while (true) {
                try (ServerSocket s = new ServerSocket()) {
                    s.setReuseAddress(true);
                    s.bind(new InetSocketAddress(PORT));
                    while (true) { Socket c = s.accept(); pool.execute(() -> serve(c)); }
                } catch (IOException e) {
                    try { Thread.sleep(2000); } catch (InterruptedException x) { return; }
                }
            }
        }, "hub");
        t.setDaemon(true);
        t.start();
    }

    private static boolean same(String a, String b) {
        return MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }

    private void serve(Socket c) {
        try (Socket s = c) {
            s.setSoTimeout(5000);
            s.setTcpNoDelay(true);
            BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.ISO_8859_1), 2048);
            String first = in.readLine();
            for (int n = 0; n < 60; n++) { String h = in.readLine(); if (h == null || h.isEmpty()) break; }
            OutputStream out = new BufferedOutputStream(s.getOutputStream(), 1 << 16);
            String[] w = first == null ? new String[0] : first.split(" ");
            if (w.length < 2 || !w[0].equals("GET")) { reply(out, "400 Bad Request", "{}"); return; }
            String path = w[1], arg = "";
            int q = path.indexOf('=');
            if (q > 0) arg = URLDecoder.decode(path.substring(q + 1), "UTF-8");
            if (path.equals("/hello")) {
                reply(out, "200 OK", "{\"app\":\"vachanam-tab\",\"id\":\"" + id + "\",\"name\":\"" + name.replaceAll("[\\\\\"\\p{Cntrl}]", "") + "\",\"sharing\":" + sharing + "}");
            } else if (path.startsWith("/pair?code=")) {
                boolean ok;
                synchronized (this) {
                    ok = same(arg, code);
                    // Five wrong guesses and the number changes, so it cannot be worked through.
                    if (ok) { prefs.edit().putBoolean("paired", true).apply(); newCode(); }
                    else if (++wrong >= 5) newCode();
                }
                reply(out, ok ? "200 OK" : "403 Forbidden", ok ? "{\"token\":\"" + token + "\"}" : "{}");
                tell();
            } else if (path.startsWith("/unpair?token=")) {
                boolean ok = same(arg, token);
                // A new secret: whoever held the old one, and is watching now, is out.
                if (ok) synchronized (this) { prefs.edit().remove("token").putBoolean("paired", false).commit(); token = keep("token"); newCode(); }
                reply(out, ok ? "200 OK" : "403 Forbidden", "{}");
                tell();
            } else if (path.startsWith("/stream?token=")) {
                if (!same(arg, token)) reply(out, "403 Forbidden", "{}");
                else if (!sharing) reply(out, "409 Conflict", "{}");
                else stream(out);
            } else reply(out, "404 Not Found", "{}");
        } catch (Exception ignored) { }
    }

    private static void reply(OutputStream out, String status, String json) throws IOException {
        byte[] b = json.getBytes(StandardCharsets.UTF_8);
        out.write(("HTTP/1.1 " + status + "\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: " + b.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        out.write(b);
        out.flush();
    }

    private void stream(OutputStream out) throws Exception {
        Viewer v = new Viewer();
        viewers.add(v);
        tell();
        try {
            out.write("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
            out.flush();
            Runnable r = needKeyFrame; if (r != null) r.run();
            String mine = token;
            while (sharing && mine.equals(token)) {
                byte[] f = v.queue.poll(1, TimeUnit.SECONDS);
                // An empty message keeps the line alive and notices a laptop that has gone.
                if (f == null) f = new byte[]{0, 0, 0, 1, 0};
                out.write(f);
                if (v.queue.isEmpty()) out.flush();
            }
        } finally { viewers.remove(v); tell(); }
    }

    /** One message is: length (4 bytes), flags (1 byte), then H.264. */
    void send(byte[] h264, int flags) {
        if (viewers.isEmpty()) return;
        int n = h264.length + 1;
        byte[] m = new byte[n + 4];
        m[0] = (byte) (n >>> 24); m[1] = (byte) (n >>> 16); m[2] = (byte) (n >>> 8); m[3] = (byte) n; m[4] = (byte) flags;
        System.arraycopy(h264, 0, m, 5, h264.length);
        boolean ask = false;
        for (Viewer v : viewers) synchronized (v) {
            if (v.waiting && (flags & KEY) == 0) continue;
            v.waiting = false;
            if (!v.queue.offer(m)) { v.queue.clear(); v.waiting = true; ask = true; }
        }
        Runnable r = needKeyFrame;
        if (ask && r != null) r.run();
    }

    void setSharing(boolean on) { sharing = on; tell(); }
}
