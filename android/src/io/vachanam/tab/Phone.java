package io.vachanam.tab;

import android.app.*;
import android.content.*;
import android.database.Cursor;
import android.net.Uri;
import android.os.*;
import android.provider.MediaStore;
import java.io.*;
import org.json.JSONObject;

/** What the engine may ask Android to do. */
final class Phone implements Engine.Hands {
    private final Context app;
    private final Engine engine;
    private final Handler main = new Handler(Looper.getMainLooper());
    Phone(Context c, Engine e) { app = c; engine = e; }

    @Override public void ask(JSONObject q, Engine.Reply r) throws Exception {
        MainActivity a = MainActivity.open;
        String path = q.optString("path");
        switch (q.getString("what")) {
            case "pick": if (a == null) r.say(null); else main.post(() -> a.pick(r)); return;
            case "capture":
                if (!q.optBoolean("on")) { app.stopService(new Intent(app, ShareService.class)); app.stopService(new Intent(app, CameraService.class)); r.say(true); }
                else if (a == null) r.say(false); else main.post(() -> a.capture(r));
                return;
            case "camera":
                if (!q.optBoolean("on")) { app.stopService(new Intent(app, CameraService.class)); app.stopService(new Intent(app, ShareService.class)); r.say(true); }
                else if (a == null) r.say(false); else main.post(() -> a.camera(r));
                return;
            case "control": { CameraService c = CameraService.on; if (c != null) c.command(q); r.say(c != null); return; }
            case "key": { Runnable k = ShareService.wholePicture; if (k != null) k.run(); r.say(true); return; }
            case "working": {
                Intent i = new Intent(app, WorkService.class);
                try { if (q.optBoolean("on")) app.startForegroundService(i); else app.stopService(i); } catch (IllegalStateException e) { android.util.Log.w(Engine.TAG, "working", e); }
                r.say(true); return;
            }
            case "progress": WorkService.show(app, q.optString("title"), q.optInt("percent")); r.say(true); return;
            case "finished": WorkService.finished(app, q.optString("title"), q.optBoolean("ok")); r.say(true); return;
            case "battery": { BatteryManager b = app.getSystemService(BatteryManager.class); r.say(b != null && !b.isCharging()); return; }
            case "keep": r.say(keep(app, new File(path))); return;
            case "watch": start(new Intent(Intent.ACTION_VIEW).setDataAndType(find(path), "video/mp4").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)); r.say(true); return;
            case "send": start(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("video/mp4").putExtra(Intent.EXTRA_STREAM, find(path)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "Send the video")); r.say(true); return;
            case "gallery": start(new Intent(Intent.ACTION_VIEW, MediaStore.Video.Media.EXTERNAL_CONTENT_URI)); r.say(true); return;
            case "wifi": start(new Intent(Build.VERSION.SDK_INT >= 29 ? android.provider.Settings.Panel.ACTION_INTERNET_CONNECTIVITY : android.provider.Settings.ACTION_WIFI_SETTINGS)); r.say(true); return;
            case "clip": main.post(() -> { CharSequence t = null; try { ClipData d = app.getSystemService(ClipboardManager.class).getPrimaryClip(); if (d != null && d.getItemCount() > 0) t = d.getItemAt(0).coerceToText(app); } catch (Exception ignored) { } r.say(t == null ? "" : t.toString()); }); return;
            case "install": install(new File(path)); r.say(true); return;
            case "report": r.say(report()); return;
            default: r.say(null);
        }
    }
    private void start(Intent i) { Context c = MainActivity.open; (c == null ? app : c).startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }

    /** Into the gallery, in an album of its own. */
    static String keep(Context app, File f) throws IOException {
        ContentResolver cr = app.getContentResolver();
        ContentValues v = new ContentValues();
        v.put(MediaStore.Video.Media.DISPLAY_NAME, f.getName()); v.put(MediaStore.Video.Media.MIME_TYPE, "video/mp4");
        if (Build.VERSION.SDK_INT >= 29) { v.put(MediaStore.Video.Media.RELATIVE_PATH, "Movies/Vachanam"); v.put(MediaStore.Video.Media.IS_PENDING, 1); }
        else { File d = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES), "Vachanam"); d.mkdirs(); v.put(MediaStore.Video.Media.DATA, new File(d, f.getName()).getPath()); }
        Uri u = cr.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, v);
        if (u == null) throw new IOException("gallery");
        try (InputStream i = new FileInputStream(f); OutputStream o = cr.openOutputStream(u)) { byte[] b = new byte[1 << 16]; for (int n; (n = i.read(b)) > 0; ) o.write(b, 0, n); }
        catch (IOException e) { cr.delete(u, null, null); throw e; }
        if (Build.VERSION.SDK_INT >= 29) { ContentValues d = new ContentValues(); d.put(MediaStore.Video.Media.IS_PENDING, 0); cr.update(u, d, null, null); }
        f.delete();
        try (Cursor c = cr.query(u, new String[]{MediaStore.Video.Media.DATA}, null, null, null)) { return c != null && c.moveToFirst() && c.getString(0) != null ? c.getString(0) : f.getName(); }
    }
    private Uri find(String path) {
        try (Cursor c = app.getContentResolver().query(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, new String[]{MediaStore.Video.Media._ID}, MediaStore.Video.Media.DATA + "=?", new String[]{path}, null)) {
            if (c != null && c.moveToFirst()) return ContentUris.withAppendedId(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, c.getLong(0));
        }
        throw new IllegalStateException("The video is not in the gallery any more");
    }

    /** Android shows its own question before anything is replaced, and refuses an app signed by somebody else. */
    private void install(File apk) throws IOException {
        android.content.pm.PackageInstaller pi = app.getPackageManager().getPackageInstaller();
        android.content.pm.PackageInstaller.SessionParams p = new android.content.pm.PackageInstaller.SessionParams(android.content.pm.PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        p.setAppPackageName(app.getPackageName());
        int id = pi.createSession(p);
        try (android.content.pm.PackageInstaller.Session s = pi.openSession(id)) {
            try (InputStream i = new FileInputStream(apk); OutputStream o = s.openWrite("app", 0, apk.length())) { byte[] b = new byte[1 << 16]; for (int n; (n = i.read(b)) > 0; ) o.write(b, 0, n); s.fsync(o); }
            s.commit(PendingIntent.getBroadcast(app, id, new Intent(app, Installed.class), PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0)).getIntentSender());
        }
    }
    public static final class Installed extends BroadcastReceiver {
        @Override public void onReceive(Context c, Intent i) {
            int s = i.getIntExtra(android.content.pm.PackageInstaller.EXTRA_STATUS, -1);
            if (s == android.content.pm.PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent ask = i.getParcelableExtra(Intent.EXTRA_INTENT);
                Context a = MainActivity.open; if (ask != null) (a == null ? c : a).startActivity(ask.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } else android.util.Log.i(Engine.TAG, "install " + s + " " + i.getStringExtra(android.content.pm.PackageInstaller.EXTRA_STATUS_MESSAGE));
        }
    }

    /** Opens the share sheet with the log as text, so it can go by WhatsApp. It never contains a key. */
    private String report() throws IOException {
        File log = new File(app.getFilesDir(), "data/log.txt");
        String t = log.exists() ? Engine.read(log) : "(no log)";
        t = "Vachanam on " + Build.MANUFACTURER + " " + Build.MODEL + ", Android " + Build.VERSION.RELEASE + ", " + Build.SUPPORTED_ABIS[0] + "\n" + t.substring(Math.max(0, t.length() - 60_000));
        start(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, t), "Send the report to Joshua"));
        return "sent";
    }
}
