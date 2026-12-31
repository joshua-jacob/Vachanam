package io.vachanam.tab;

import android.Manifest;
import android.app.Activity;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.*;
import android.graphics.drawable.GradientDrawable;
import android.media.projection.*;
import android.os.*;
import android.view.*;
import android.widget.*;

/** One big button. */
public final class MainActivity extends Activity {
    private static final int INK = 0xff1b1d2a, SOFT = 0xff565c70, BLUE = 0xff1f2a5c, GOLD = 0xfff2a71b;
    private Hub hub;
    private TextView title, text, code;
    private Button button;

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        hub = Hub.get(this);
        int p = dp(28);
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL); l.setGravity(Gravity.CENTER); l.setPadding(p, p, p, p);
        ImageView logo = new ImageView(this); logo.setImageResource(R.mipmap.icon);
        l.addView(logo, new LinearLayout.LayoutParams(dp(96), dp(96)));
        title = label(30, INK, true); text = label(22, SOFT, false); code = label(60, BLUE, true);
        code.setLetterSpacing(.25f);
        button = new Button(this); button.setAllCaps(false); button.setTextSize(28); button.setTypeface(Typeface.DEFAULT_BOLD); button.setTextColor(Color.WHITE); button.setPadding(p, p, p, p);
        button.setOnClickListener(v -> { if (hub.sharing) startService(new Intent(this, ShareService.class).setAction(ShareService.STOP)); else ask(); });
        LinearLayout.LayoutParams wide = new LinearLayout.LayoutParams(Math.min(dp(560), getResources().getDisplayMetrics().widthPixels - 2 * p), -2);
        wide.setMargins(0, dp(24), 0, dp(24));
        l.addView(title); l.addView(button, wide); l.addView(text); l.addView(code);
        ScrollView s = new ScrollView(this); s.setFillViewport(true); s.setBackgroundColor(0xfff5f6fa); s.setFitsSystemWindows(true); s.addView(l);
        setContentView(s);
    }
    private int dp(int n) { return (int) (n * getResources().getDisplayMetrics().density); }
    private TextView label(int size, int colour, boolean bold) {
        TextView t = new TextView(this); t.setTextSize(size); t.setTextColor(colour); t.setGravity(Gravity.CENTER); t.setPadding(0, dp(8), 0, dp(8));
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private void draw() {
        boolean on = hub.sharing, seen = hub.watching() > 0;
        title.setText(!on ? "Show this tablet on the laptop" : seen ? "The laptop is showing your screen" : "Ready. Now look at the laptop");
        button.setText(on ? "Stop showing" : "Show my screen");
        GradientDrawable g = new GradientDrawable(); g.setCornerRadius(dp(18)); g.setColor(on ? 0xff9b1c1c : BLUE); button.setBackground(g);
        text.setText(on ? (seen ? "Press the Home button and open anything you like. The laptop will show it." : "On the laptop, open Vachanam and press Tablet.")
                : "Both must be on the same Wi-Fi, or the laptop on this tablet's hotspot.\nOn the laptop, open Vachanam and press Tablet.");
        code.setVisibility(seen ? View.GONE : View.VISIBLE);
        code.setText(hub.code());
        if (!seen) text.append("\n\nIf the laptop asks for a number, type this:");
    }

    private void ask() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED && !getPreferences(0).getBoolean("asked", false)) {
            getPreferences(0).edit().putBoolean("asked", true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 2);
            return;
        }
        MediaProjectionManager m = getSystemService(MediaProjectionManager.class);
        // Straight to "whole screen", so he is not asked to choose between one app and everything.
        startActivityForResult(Build.VERSION.SDK_INT >= 34 ? m.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay()) : m.createScreenCaptureIntent(), 1);
    }
    @Override public void onRequestPermissionsResult(int r, String[] p, int[] g) { if (r == 2) ask(); }
    @Override protected void onActivityResult(int r, int result, Intent data) {
        if (r != 1) return;
        if (result != RESULT_OK || data == null) { Toast.makeText(this, "Press the button again, then press Share screen or Start now.", Toast.LENGTH_LONG).show(); return; }
        startForegroundService(new Intent(this, ShareService.class).putExtra("result", result).putExtra("data", data));
    }
    @Override protected void onResume() { super.onResume(); hub.listener = () -> runOnUiThread(this::draw); draw(); }
    @Override protected void onPause() { hub.listener = null; super.onPause(); }
}
