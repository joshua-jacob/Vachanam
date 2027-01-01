package io.vachanam.tab;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.hardware.display.*;
import android.media.*;
import android.media.projection.*;
import android.net.wifi.WifiManager;
import android.os.*;
import android.util.DisplayMetrics;
import android.view.*;
import java.nio.ByteBuffer;

/** Keeps the screen going out while other apps are in front. */
public final class ShareService extends Service {
    static final String STOP = "stop";
    private static final int LONG_SIDE = 1600;
    private MediaProjection projection;
    private VirtualDisplay display;
    private MediaCodec encoder;
    private int width, height;
    private final Handler main = new Handler(Looper.getMainLooper());
    private HandlerThread worker;
    private Handler work;
    private WifiManager.WifiLock wifi;
    /** Ask for a whole picture next. */
    static volatile Runnable wholePicture;
    private Sender sender;

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public int onStartCommand(Intent i, int flags, int startId) {
        if (i == null || STOP.equals(i.getAction())) { Engine.get(this).tell("capture", false); stopSelf(); return START_NOT_STICKY; }
        if (projection != null) return START_NOT_STICKY;
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("share", "Sharing the screen", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, ShareService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        Notification n = new Notification.Builder(this, "share").setSmallIcon(android.R.drawable.ic_menu_slideshow).setContentTitle("Your screen is being shared")
                .setContentIntent(open).setOngoing(true).addAction(new Notification.Action.Builder(null, "Stop", stop).build()).build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION); else startForeground(1, n);
        try {
            projection = getSystemService(MediaProjectionManager.class).getMediaProjection(i.getIntExtra("result", 0), (Intent) i.getParcelableExtra("data"));
            projection.registerCallback(new MediaProjection.Callback() { @Override public void onStop() { Engine.get(ShareService.this).tell("capture", false); stopSelf(); } }, main);
            worker = new HandlerThread("encoder"); worker.start(); work = new Handler(worker.getLooper());
            wifi = ((WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE)).createWifiLock(Build.VERSION.SDK_INT >= 29 ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF, "vachanam");
            wifi.acquire();
            sender = new Sender(Engine.get(this).door); sender.start();
            wholePicture = () -> work.post(() -> { try { if (encoder != null) { Bundle b = new Bundle(); b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0); encoder.setParameters(b); } } catch (IllegalStateException ignored) { } });
            work.post(this::begin);
        } catch (Exception e) {
            android.util.Log.e("Vachanam", "start", e);
            Engine.get(this).tell("capture", false);
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private int[] size() {
        DisplayMetrics m = new DisplayMetrics();
        getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(m);
        double k = Math.min(1, (double) LONG_SIDE / Math.max(m.widthPixels, m.heightPixels));
        return new int[]{(int) (m.widthPixels * k) / 16 * 16, (int) (m.heightPixels * k) / 16 * 16, m.densityDpi};
    }

    /** (Re)build the encoder for the way the tablet is being held. Runs on the worker. */
    private void begin() {
        try {
            int[] s = size();
            if (encoder != null && s[0] == width && s[1] == height) return;
            MediaCodec old = encoder;
            width = s[0]; height = s[1];
            MediaFormat f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height);
            f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
            f.setInteger(MediaFormat.KEY_BIT_RATE, 6_000_000);
            f.setInteger(MediaFormat.KEY_FRAME_RATE, 30);
            f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 5);
            f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 200_000);
            if (Build.VERSION.SDK_INT >= 29) f.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
            MediaCodec e = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
            final byte[][] head = {new byte[0]};
            e.setCallback(new MediaCodec.Callback() {
                @Override public void onInputBufferAvailable(MediaCodec c, int i) { }
                @Override public void onOutputBufferAvailable(MediaCodec c, int i, MediaCodec.BufferInfo b) {
                    try {
                        ByteBuffer o = c.getOutputBuffer(i);
                        byte[] d = new byte[b.size];
                        o.position(b.offset); o.get(d);
                        c.releaseOutputBuffer(i, false);
                        if (d.length == 0) return;
                        if ((b.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) { head[0] = d; return; }
                        boolean key = (b.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                        if (key) {
                            // Every whole picture carries its own settings, so a laptop can join at any moment.
                            byte[] both = new byte[head[0].length + d.length];
                            System.arraycopy(head[0], 0, both, 0, head[0].length);
                            System.arraycopy(d, 0, both, head[0].length, d.length);
                            d = both;
                        }
                        sender.add(d, key);
                    } catch (IllegalStateException ignored) { }
                }
                @Override public void onError(MediaCodec c, MediaCodec.CodecException x) { android.util.Log.e("Vachanam", "encoder", x); if (c == encoder) main.post(ShareService.this::stopSelf); }
                @Override public void onOutputFormatChanged(MediaCodec c, MediaFormat x) { }
            }, work);
            e.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            Surface in = e.createInputSurface();
            e.start();
            encoder = e;
            if (display == null) display = projection.createVirtualDisplay("Vachanam", width, height, s[2], DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, in, null, work);
            else { display.resize(width, height, s[2]); display.setSurface(in); }
            if (old != null) { old.stop(); old.release(); }
        } catch (Exception x) {
            android.util.Log.e("Vachanam", "begin", x);
            main.post(this::stopSelf);
        }
    }

    @Override public void onConfigurationChanged(Configuration c) {
        super.onConfigurationChanged(c);
        if (work != null) work.postDelayed(this::begin, 250);
    }

    @Override public void onDestroy() {
        wholePicture = null;
        if (sender != null) sender.over = true;
        if (work != null) work.post(() -> {
            if (display != null) display.release();
            if (encoder != null) { try { encoder.stop(); } catch (IllegalStateException ignored) { } encoder.release(); encoder = null; }
            if (projection != null) projection.stop();
            worker.quitSafely();
        });
        if (wifi != null && wifi.isHeld()) wifi.release();
        super.onDestroy();
    }
}
