package io.vachanam.tab;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.*;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.*;
import android.media.projection.*;
import android.net.Uri;
import android.os.*;
import android.provider.OpenableColumns;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import java.io.*;
import org.json.JSONObject;

/** The window. Everything in it is drawn by the same pages as on the laptop. */
public final class MainActivity extends Activity {
    static volatile MainActivity open;
    private static final int PICK = 1, CAPTURE = 2;
    private final Handler main = new Handler(Looper.getMainLooper());
    private FrameLayout frame;
    private WebView web;
    private TextView wait;
    private View full;
    private WebChromeClient.CustomViewCallback fullDone;
    private Engine.Reply reply;
    private String shared;
    private boolean ready;

    @SuppressLint("SetJavaScriptEnabled")
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        open = this;
        frame = new FrameLayout(this); frame.setBackgroundColor(0xff1f2a5c);
        wait = new TextView(this); wait.setTextColor(Color.WHITE); wait.setTextSize(24); wait.setGravity(Gravity.CENTER); wait.setPadding(60, 60, 60, 60);
        wait.setText("Vachanam\n\nGetting ready…\nThe first time takes a minute.");
        frame.addView(wait);
        setContentView(frame);
        // New Android draws apps under its own bars; stay out of them, except for a full screen picture.
        frame.setOnApplyWindowInsetsListener((v, i) -> {
            if (Build.VERSION.SDK_INT >= 30) { Insets s = full != null ? Insets.NONE : i.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime()); v.setPadding(s.left, s.top, s.right, s.bottom); return WindowInsets.CONSUMED; }
            return v.onApplyWindowInsets(i);
        });
        web = new WebView(this);
        WebSettings s = web.getSettings(); s.setJavaScriptEnabled(true); s.setDomStorageEnabled(true); s.setMediaPlaybackRequiresUserGesture(false); s.setAllowFileAccess(false); s.setAllowContentAccess(false); s.setTextZoom(100);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                if (r.getUrl().toString().startsWith(Engine.AT + "/")) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, r.getUrl())); } catch (ActivityNotFoundException ignored) { }
                return true;
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) { if (r.isForMainFrame()) { ready = false; v.setVisibility(View.INVISIBLE); main.postDelayed(MainActivity.this::load, 700); } }
            @Override public void onPageFinished(WebView v, String u) { if (!u.startsWith(Engine.AT) || v.getTitle() == null || !v.getTitle().contains("Vachanam")) return; ready = true; v.setVisibility(View.VISIBLE); wait.setVisibility(View.GONE); give(); }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onShowCustomView(View v, CustomViewCallback cb) { full = v; fullDone = cb; frame.addView(v, new FrameLayout.LayoutParams(-1, -1)); web.setVisibility(View.GONE); bars(false); }
            @Override public void onHideCustomView() { if (full == null) return; frame.removeView(full); full = null; web.setVisibility(View.VISIBLE); bars(true); fullDone.onCustomViewHidden(); }
            @Override public boolean onConsoleMessage(ConsoleMessage m) { if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) android.util.Log.w(Engine.TAG, "page: " + m.message()); return true; }
        });
        web.setVisibility(View.INVISIBLE);
        frame.addView(web, 0, new FrameLayout.LayoutParams(-1, -1));
        take(getIntent());
        new Thread(() -> { Engine e = Engine.get(this); try { e.unpacked.await(); } catch (InterruptedException ignored) { } main.postDelayed(this::load, 600); }).start();
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 9);
        else if (Build.VERSION.SDK_INT < 29 && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, 9);
    }
    private void load() {
        if (isDestroyed() || ready) return;
        String t = Engine.get(this).trouble();
        if (t != null) { wait.setText(t); return; }
        web.loadUrl(Engine.AT + "/?k=" + Engine.get(this).door);
    }
    private void bars(boolean on) {
        if (Build.VERSION.SDK_INT >= 30) { WindowInsetsController c = getWindow().getInsetsController(); if (c != null) { c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE); if (on) c.show(WindowInsets.Type.systemBars()); else c.hide(WindowInsets.Type.systemBars()); } }
        else getWindow().getDecorView().setSystemUiVisibility(on ? 0 : View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        frame.requestApplyInsets();
    }

    /** A YouTube link sent here with YouTube's own Share button. */
    private void take(Intent i) { if (Intent.ACTION_SEND.equals(i.getAction()) && i.getStringExtra(Intent.EXTRA_TEXT) != null) { shared = i.getStringExtra(Intent.EXTRA_TEXT); i.setAction(null); } }
    private void give() { if (shared != null && ready) { web.evaluateJavascript("window.fromOutside&&fromOutside(" + JSONObject.quote(shared) + ")", null); shared = null; } }
    @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); take(i); give(); }

    void pick(Engine.Reply r) {
        reply = r;
        startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("video/*"), PICK);
    }
    void capture(Engine.Reply r) {
        reply = r;
        MediaProjectionManager m = getSystemService(MediaProjectionManager.class);
        // Straight to "whole screen", so he is not asked to choose between one app and everything.
        startActivityForResult(Build.VERSION.SDK_INT >= 34 ? m.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay()) : m.createScreenCaptureIntent(), CAPTURE);
    }
    void camera(Engine.Reply r) {
        reply = r;
        java.util.List<String> need = new java.util.ArrayList<>();
        for (String p : new String[]{Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO}) if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) need.add(p);
        if (Build.VERSION.SDK_INT >= 31 && checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED && !need.isEmpty()) need.add(Manifest.permission.BLUETOOTH_CONNECT);
        if (need.isEmpty()) started(); else requestPermissions(need.toArray(new String[0]), 8);
    }
    private void started() {
        Engine.Reply r = reply; reply = null; if (r == null) return;
        boolean ok = checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if (ok) startForegroundService(new Intent(this, CameraService.class));
        else Toast.makeText(this, "Vachanam needs the camera and the microphone for this. Press it again and choose Allow.", Toast.LENGTH_LONG).show();
        r.say(ok);
    }
    @Override public void onRequestPermissionsResult(int q, String[] p, int[] g) { if (q == 8) started(); }
    @Override protected void onActivityResult(int q, int result, Intent d) {
        Engine.Reply r = reply; reply = null;
        if (r == null) return;
        if (q == CAPTURE) {
            if (result == RESULT_OK && d != null) { startForegroundService(new Intent(this, ShareService.class).putExtra("result", result).putExtra("data", d)); r.say(true); } else r.say(false);
        } else if (q == PICK) {
            if (result != RESULT_OK || d == null || d.getData() == null) { r.say(null); return; }
            Uri u = d.getData();
            new Thread(() -> { try { r.say(new JSONObject().put("path", bring(u))); } catch (Exception e) { android.util.Log.e(Engine.TAG, "pick", e); try { r.say(new JSONObject().put("error", "That video could not be opened.")); } catch (org.json.JSONException ignored) { } } }).start();
        }
    }
    /** The engine needs a real file, and a picked video is only lent to us. */
    private String bring(Uri u) throws IOException {
        String name = "video.mp4";
        try (Cursor c = getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) { if (c != null && c.moveToFirst() && c.getString(0) != null) name = c.getString(0).replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_"); }
        if (name.lastIndexOf('.') < 1) name += ".mp4";
        File dir = new File(getFilesDir(), "data/dropped/" + System.currentTimeMillis()); dir.mkdirs();
        File f = new File(dir, name);
        try (InputStream i = getContentResolver().openInputStream(u); OutputStream o = new FileOutputStream(f)) { byte[] b = new byte[1 << 17]; for (int n; (n = i.read(b)) > 0; ) o.write(b, 0, n); }
        return f.getPath();
    }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        if (full != null) { web.evaluateJavascript("document.exitFullscreen()", null); return; }
        if (!ready) { super.onBackPressed(); return; }
        web.evaluateJavascript("window.goBack&&goBack()", v -> { if (!"true".equals(v)) moveTaskToBack(true); });
    }
    @Override protected void onDestroy() { if (open == this) open = null; web.destroy(); super.onDestroy(); }
}
