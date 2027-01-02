package io.vachanam.tab;

import android.content.Context;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.*;
import java.util.concurrent.*;
import java.util.zip.*;
import org.json.JSONObject;

/**
 * The app itself is the same program that runs on the laptop. This unpacks it, keeps it running, and does for it
 * what only Android can: it asks with a line starting @@, and is answered with a line of JSON.
 */
final class Engine {
    static final String AT = "http://127.0.0.1:47811", TAG = "Vachanam";
    interface Hands { void ask(JSONObject q, Reply r) throws Exception; }
    interface Reply { void say(Object value); }

    private static Engine one;
    static synchronized Engine get(Context c) { if (one == null) one = new Engine(c.getApplicationContext()); return one; }

    final String door;
    private final Context app;
    private final Hands hands;
    private volatile OutputStream in;
    private volatile String trouble;
    final CountDownLatch unpacked = new CountDownLatch(1);

    private Engine(Context c) {
        app = c;
        byte[] b = new byte[24]; new SecureRandom().nextBytes(b);
        StringBuilder s = new StringBuilder(); for (byte x : b) s.append(String.format("%02x", x));
        door = s.toString();
        hands = new Phone(c, this);
        Thread t = new Thread(this::run, "engine"); t.setDaemon(true); t.start();
    }
    String trouble() { return trouble; }

    private void run() {
        File root = new File(app.getNoBackupFilesDir(), "engine");
        try { unpack(root); } catch (Exception e) { Log.e(TAG, "unpack", e); trouble = "The app could not be set up. Please free some space on this device, then open it again."; unpacked.countDown(); return; }
        unpacked.countDown();
        for (int quick = 0; ; ) {
            long began = System.currentTimeMillis();
            try { once(root); } catch (Exception e) { Log.e(TAG, "engine", e); }
            in = null;
            // Whatever was being filmed is saved rather than left running with nobody to stop it.
            app.stopService(new android.content.Intent(app, CameraService.class)); app.stopService(new android.content.Intent(app, ShareService.class));
            quick = System.currentTimeMillis() - began < 10_000 ? quick + 1 : 0;
            if (quick > 5) { trouble = "The app could not start on this device. Please tell Joshua."; return; }
            try { Thread.sleep(700L * (quick + 1)); } catch (InterruptedException e) { return; }
        }
    }

    private void once(File root) throws Exception {
        String lib = app.getApplicationInfo().nativeLibraryDir, libs = new File(root, "lib").getPath(), py = new File(root, "python").getPath();
        ProcessBuilder p = new ProcessBuilder(lib + "/libnode.so", new File(root, "server.mjs").getPath());
        Map<String, String> e = p.environment();
        e.put("LD_LIBRARY_PATH", libs + ":" + py + "/lib"); e.put("PYTHONHOME", py); e.put("SSL_CERT_FILE", new File(root, "cert.pem").getPath()); e.put("NODE_EXTRA_CA_CERTS", new File(root, "cert.pem").getPath());
        e.put("FONTCONFIG_FILE", new File(root, "fonts.conf").getPath());
        e.put("HOME", app.getFilesDir().getPath()); e.put("TMPDIR", app.getCacheDir().getPath());
        e.put("VACHANAM_ANDROID", "1"); e.put("VACHANAM_ROOT", root.getPath()); e.put("VACHANAM_LIB", lib); e.put("VACHANAM_DOOR", door);
        e.put("VACHANAM_OUT", new File(app.getFilesDir(), "out").getPath()); e.put("CAPTIONS_DATA", new File(app.getFilesDir(), "data").getPath());
        String name = Build.VERSION.SDK_INT >= 25 ? Settings.Global.getString(app.getContentResolver(), Settings.Global.DEVICE_NAME) : null;
        e.put("VACHANAM_NAME", name == null || name.isEmpty() ? Build.MODEL : name);
        // Only in a test copy: updates from somewhere else than the real place.
        File test = new File(app.getFilesDir(), "source.txt");
        if ((app.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0 && test.exists()) e.put("CAPTIONS_SOURCE", read(test).trim());
        p.directory(app.getFilesDir());
        Process run = p.start();
        in = run.getOutputStream();
        Thread err = new Thread(() -> { try (BufferedReader r = new BufferedReader(new InputStreamReader(run.getErrorStream(), StandardCharsets.UTF_8))) { for (String l; (l = r.readLine()) != null; ) Log.w(TAG, l); } catch (IOException ignored) { } }, "engine-err");
        err.start();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(run.getInputStream(), StandardCharsets.UTF_8))) {
            for (String l; (l = r.readLine()) != null; ) {
                if (!l.startsWith("@@")) { Log.i(TAG, l); continue; }
                JSONObject q = new JSONObject(l.substring(2));
                long id = q.getLong("id");
                Reply reply = v -> say(id, null, v);
                try { hands.ask(q, reply); } catch (Exception x) { Log.e(TAG, q.optString("what"), x); reply.say(JSONObject.NULL); }
            }
        }
        Log.w(TAG, "engine ended " + run.waitFor());
    }

    private void say(long id, String event, Object value) {
        try {
            JSONObject j = new JSONObject(); if (event == null) j.put("id", id); else j.put("event", event);
            j.put("value", value == null ? JSONObject.NULL : value);
            OutputStream o = in;
            if (o != null) synchronized (this) { o.write((j + "\n").getBytes(StandardCharsets.UTF_8)); o.flush(); }
        } catch (Exception e) { Log.w(TAG, "say", e); }
    }
    /** Into the same log as everything else, so that a report says what went wrong on this side too. */
    static void log(String what, Throwable e) {
        android.util.Log.w(TAG, what, e);
        Engine x = one; if (x != null) x.tell("log", what + (e == null ? "" : ": " + e + (e.getStackTrace().length > 0 ? " at " + e.getStackTrace()[0] : "")));
    }
    void tell(String event, Object value) { new Thread(() -> say(0, event, value)).start(); }

    /** Once for each version of the app. */
    private void unpack(File root) throws IOException, android.content.pm.PackageManager.NameNotFoundException {
        String mark = String.valueOf(app.getPackageManager().getPackageInfo(app.getPackageName(), 0).lastUpdateTime);
        File done = new File(root, "done");
        if (done.exists() && mark.equals(read(done))) return;
        wipe(root);
        if (!root.mkdirs() && !root.isDirectory()) throw new IOException("no room");
        String base = root.getCanonicalPath() + File.separator;
        try (ZipInputStream z = new ZipInputStream(new BufferedInputStream(app.getAssets().open("engine.zip"), 1 << 16))) {
            byte[] b = new byte[1 << 16];
            for (ZipEntry e; (e = z.getNextEntry()) != null; ) {
                File f = new File(root, e.getName());
                if (!f.getCanonicalPath().startsWith(base)) throw new IOException("bad name");
                if (e.isDirectory()) { f.mkdirs(); continue; }
                f.getParentFile().mkdirs();
                try (OutputStream o = new FileOutputStream(f)) { for (int n; (n = z.read(b)) > 0; ) o.write(b, 0, n); }
            }
        }
        try (OutputStream o = new FileOutputStream(done)) { o.write(mark.getBytes(StandardCharsets.UTF_8)); }
    }
    static String read(File f) throws IOException {
        try (InputStream i = new FileInputStream(f)) { ByteArrayOutputStream o = new ByteArrayOutputStream(); byte[] b = new byte[8192]; for (int n; (n = i.read(b)) > 0; ) o.write(b, 0, n); return o.toString("UTF-8"); }
    }
    static void wipe(File f) { File[] l = f.listFiles(); if (l != null) for (File x : l) wipe(x); f.delete(); }
}
