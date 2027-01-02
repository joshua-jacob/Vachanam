package io.vachanam.tab;

import android.annotation.SuppressLint;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.graphics.Rect;
import android.hardware.camera2.*;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.*;
import android.os.*;
import android.util.Range;
import android.util.Size;
import android.view.*;
import java.io.*;
import java.nio.ByteBuffer;
import java.util.*;
import org.json.*;

/**
 * This phone as somebody else's camera: a small live picture goes out to them, and when they press Record the
 * full quality video is made here and kept in this phone's gallery.
 */
@SuppressLint("MissingPermission")
public final class CameraService extends Service {
    static volatile CameraService on;
    private final Handler main = new Handler(Looper.getMainLooper());
    private HandlerThread worker, codecs;
    /** work: the camera and what is asked of it. video: pictures coming out of the encoders, which must never wait for work. */
    private Handler work, video;
    private Sender sender;
    private CameraManager manager;
    private CameraDevice camera;
    private CameraCaptureSession session;
    private CaptureRequest.Builder request;
    private CameraCharacteristics about;
    /** Two encoders, both running from the start: a small picture to send, and the real one to record. */
    private MediaCodec encoder, best;
    private Surface small, big;
    private volatile Film film;
    /** The one that is being finished: it still takes the last of its pictures. */
    private volatile Film tail;
    private volatile long lastPicture, clock = Long.MIN_VALUE;
    private volatile boolean closed;
    /** This phone cannot do two at once, so the one picture is both sent and recorded. */
    private boolean single;
    private boolean front, light, busy, saving;
    private float zoom = 1;
    private int held, mic, recordTurn;
    private String saved = "", problem = "";
    private OrientationEventListener tilt;
    private PowerManager.WakeLock awake;

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public int onStartCommand(Intent i, int flags, int id) {
        if (i == null || ShareService.STOP.equals(i.getAction())) { Engine.get(this).tell("capture", false); stopSelf(); return START_NOT_STICKY; }
        if (on != null) return START_NOT_STICKY;
        on = this;
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("share", "Sharing the screen", NotificationManager.IMPORTANCE_LOW));
        Notification n = new Notification.Builder(this, "share").setSmallIcon(android.R.drawable.ic_menu_camera).setContentTitle("This phone is the camera").setOngoing(true)
                .setContentIntent(PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE))
                .addAction(new Notification.Action.Builder(null, "Stop", PendingIntent.getService(this, 3, new Intent(this, CameraService.class).setAction(ShareService.STOP), PendingIntent.FLAG_IMMUTABLE)).build()).build();
        if (Build.VERSION.SDK_INT >= 30) startForeground(4, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA | ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE); else startForeground(4, n);
        awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vachanam:camera"); awake.acquire(6 * 3600_000L);
        worker = new HandlerThread("camera"); worker.start(); work = new Handler(worker.getLooper());
        codecs = new HandlerThread("pictures"); codecs.start(); video = new Handler(codecs.getLooper());
        manager = getSystemService(CameraManager.class);
        // Only in a test copy: behave like a phone that cannot do two pictures at once.
        single = (getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0 && new File(getFilesDir(), "single.txt").exists();
        sender = new Sender(Engine.get(this).door); sender.start();
        ShareService.wholePicture = () -> whole(encoder);
        // Which way up the phone is standing, even if its screen is locked to one way.
        tilt = new OrientationEventListener(this) { @Override public void onOrientationChanged(int d) { if (d != ORIENTATION_UNKNOWN) { int q = ((d + 45) / 90 * 90) % 360; if (q != held && Math.abs(((d - q + 540) % 360) - 180) < 30) held = q; } } };
        if (tilt.canDetectOrientation()) tilt.enable();
        work.post(this::open);
        work.postDelayed(tell, 500);
        return START_NOT_STICKY;
    }

    /** Turn needed to make the picture upright. */
    private int turn() {
        if (about == null) return 0;
        Integer s = about.get(CameraCharacteristics.SENSOR_ORIENTATION);
        return ((s == null ? 90 : s) + (front ? -held : held) + 360) % 360;
    }
    private void fail(String text, Exception e) { Engine.log("camera: " + text, e); problem = text; busy = false; }
    private void whole(MediaCodec c) { work.post(() -> { try { if (c != null) { Bundle b = new Bundle(); b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0); c.setParameters(b); } } catch (IllegalStateException ignored) { } }); }

    private void open() {
        if (closed) return;
        try {
            String pick = null;
            for (String id : manager.getCameraIdList()) {
                Integer f = manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING);
                if (f != null && f == (front ? CameraCharacteristics.LENS_FACING_FRONT : CameraCharacteristics.LENS_FACING_BACK)) { pick = id; break; }
            }
            if (pick == null) { String[] l = manager.getCameraIdList(); if (l.length == 0) { problem = "This device has no camera."; return; } pick = l[0]; }
            about = manager.getCameraCharacteristics(pick);
            Integer lf = about.get(CameraCharacteristics.LENS_FACING); front = lf != null && lf == CameraCharacteristics.LENS_FACING_FRONT;
            zoom = 1; light = false;
            manager.openCamera(pick, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice c) { if (closed) { c.close(); return; } camera = c; problem = ""; begin(); }
                @Override public void onDisconnected(CameraDevice c) { Engine.log("camera taken by another app", null); c.close(); camera = null; finish(); problem = "Another app is using the camera. Close it, then try again."; if (!closed) work.postDelayed(CameraService.this::open, 3000); }
                @Override public void onError(CameraDevice c, int e) { Engine.log("camera error " + e, null); c.close(); camera = null; finish(); problem = "The camera stopped. Trying again…"; if (!closed) work.postDelayed(CameraService.this::open, 3000); }
            }, work);
        } catch (Exception e) { fail("The camera could not be opened.", e); if (!closed) work.postDelayed(this::open, 3000); }
    }

    private Size size(Class<?> c, int w, int h) {
        StreamConfigurationMap m = about.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
        Size best = null;
        for (Size s : m.getOutputSizes(c)) if (s.getWidth() <= w && s.getHeight() <= h && s.getWidth() * 9 == s.getHeight() * 16 && (best == null || s.getWidth() > best.getWidth())) best = s;
        if (best == null) for (Size s : m.getOutputSizes(c)) if (s.getWidth() <= w && s.getHeight() <= h && (best == null || s.getWidth() * s.getHeight() > best.getWidth() * best.getHeight())) best = s;
        return best == null ? new Size(640, 480) : best;
    }

    /** Set up once. Recording later only adds the second picture to what is asked for, and nothing restarts. */
    private void begin() {
        if (camera == null || closed) return;
        try {
            if (encoder == null) encoder = encoder(false);
            if (best == null && !single) try { best = encoder(true); } catch (Exception e) { Engine.log("second encoder", e); single = true; }
            List<Surface> out = new ArrayList<>(); out.add(small); if (!single) out.add(big);
            request = camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD);
            request.addTarget(small);
            request.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO);
            int[] af = about.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES);
            if (af != null) for (int a : af) if (a == CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO) request.set(CaptureRequest.CONTROL_AF_MODE, a);
            Range<Integer>[] fps = about.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
            if (fps != null) { Range<Integer> pick = null; for (Range<Integer> x : fps) if (x.getUpper() == 30 && (pick == null || x.getLower() < pick.getLower())) pick = x; if (pick != null) request.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, pick); }
            camera.createCaptureSession(out, new CameraCaptureSession.StateCallback() {
                @Override public void onConfigured(CameraCaptureSession s) { if (camera == null || closed) return; session = s; lastPicture = SystemClock.elapsedRealtime(); apply(); busy = false; }
                @Override public void onConfigureFailed(CameraCaptureSession s) {
                    Engine.log("camera session refused, single=" + single, null);
                    if (single) { fail("The camera could not start.", null); return; }
                    single = true; endBest(); endLive(); begin();
                }
            }, work);
        } catch (Exception e) { if (single) fail("The camera could not start.", e); else { Engine.log("two pictures", e); single = true; endBest(); endLive(); begin(); } }
    }
    private void apply() {
        try {
            request.set(CaptureRequest.FLASH_MODE, light ? CaptureRequest.FLASH_MODE_TORCH : CaptureRequest.FLASH_MODE_OFF);
            if (Build.VERSION.SDK_INT >= 30 && about.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE) != null) request.set(CaptureRequest.CONTROL_ZOOM_RATIO, zoom);
            else { Rect a = about.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE); if (a != null) { int w = (int) (a.width() / zoom / 2), h = (int) (a.height() / zoom / 2); request.set(CaptureRequest.SCALER_CROP_REGION, new Rect(a.centerX() - w, a.centerY() - h, a.centerX() + w, a.centerY() + h)); } }
            session.setRepeatingRequest(request.build(), null, work);
        } catch (Exception e) { android.util.Log.w(Engine.TAG, "apply", e); }
    }
    private float maxZoom() {
        if (about == null) return 1;
        if (Build.VERSION.SDK_INT >= 30) { Range<Float> r = about.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE); if (r != null) return Math.min(10, r.getUpper()); }
        Float z = about.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM); return z == null ? 1 : Math.min(10, z);
    }

    /** full: what is recorded. Otherwise the picture that is sent, which on some phones is recorded too. */
    private MediaCodec encoder(boolean full) throws IOException {
        Size s = full ? size(MediaCodec.class, 1920, 1080) : size(MediaCodec.class, 1280, 720);
        MediaFormat f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, s.getWidth(), s.getHeight());
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        f.setInteger(MediaFormat.KEY_BIT_RATE, full ? 14_000_000 : single ? 6_000_000 : 3_000_000); f.setInteger(MediaFormat.KEY_FRAME_RATE, 30); f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, full ? 1 : 3);
        if (Build.VERSION.SDK_INT >= 29) f.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        MediaCodec e = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        final byte[][] head = {new byte[0]}; final MediaFormat[] is = {null};
        e.setCallback(new MediaCodec.Callback() {
            @Override public void onInputBufferAvailable(MediaCodec c, int i) { }
            @Override public void onOutputFormatChanged(MediaCodec c, MediaFormat x) { is[0] = x; }
            @Override public void onOutputBufferAvailable(MediaCodec c, int i, MediaCodec.BufferInfo b) {
                try {
                    ByteBuffer o = c.getOutputBuffer(i); byte[] d = new byte[b.size]; o.position(b.offset); o.get(d); c.releaseOutputBuffer(i, false);
                    if (d.length == 0) return;
                    if ((b.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) { head[0] = d; return; }
                    boolean key = (b.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                    Film now = film != null ? film : tail;
                    if (now != null && (full || single) && is[0] != null) try { now.video(is[0], d, onOurClock(b.presentationTimeUs), key); } catch (RuntimeException x) { Engine.log("film", x); }
                    if (full) return;
                    lastPicture = SystemClock.elapsedRealtime();
                    if (key) { byte[] both = Arrays.copyOf(head[0], head[0].length + d.length); System.arraycopy(d, 0, both, head[0].length, d.length); d = both; }
                    sender.add(d, key);
                } catch (IllegalStateException ignored) { }
            }
            @Override public void onError(MediaCodec c, MediaCodec.CodecException x) { Engine.log("encoder full=" + full, x); work.post(() -> again("The picture stopped for a moment.")); }
        }, video);
        try {
            e.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            Surface in = e.createInputSurface(); e.start();
            if (full) big = in; else small = in;
            return e;
        } catch (RuntimeException x) { e.release(); throw x; }
    }
    /** Some cameras count time from when the phone was switched on, including sleep; the microphone does not. */
    private long onOurClock(long us) {
        if (clock == Long.MIN_VALUE) { long mono = System.nanoTime() / 1000, boot = SystemClock.elapsedRealtimeNanos() / 1000; clock = Math.abs(us - boot) < Math.abs(us - mono) ? mono - boot : 0; }
        return us + clock;
    }
    private static void end(MediaCodec c) { if (c == null) return; try { c.stop(); } catch (IllegalStateException ignored) { } c.release(); }
    private void endLive() { end(encoder); encoder = null; if (small != null) { small.release(); small = null; } }
    private void endBest() { end(best); best = null; if (big != null) { big.release(); big = null; } }
    /** Keeps what has been recorded, then starts the camera afresh. */
    private void again(String why) {
        if (closed) return;
        boolean was = film != null; finish();
        problem = was ? "The camera stopped. What was recorded up to then is saved. You can press Record again." : why;
        if (camera != null) camera.close(); camera = null; session = null; endBest(); endLive(); clock = Long.MIN_VALUE;
        work.postDelayed(this::open, 700);
    }

    private List<AudioDeviceInfo> mics() {
        List<AudioDeviceInfo> l = new ArrayList<>(); Set<Integer> types = new HashSet<>();
        for (AudioDeviceInfo d : getSystemService(AudioManager.class).getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            int t = d.getType();
            boolean good = t == AudioDeviceInfo.TYPE_BUILTIN_MIC || t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_USB_DEVICE || t == AudioDeviceInfo.TYPE_USB_HEADSET || t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || t == 26 /* Bluetooth LE headset */;
            if (good && (t != AudioDeviceInfo.TYPE_BUILTIN_MIC || types.add(t))) l.add(d);
        }
        return l;
    }
    private static String nameOf(AudioDeviceInfo d) {
        switch (d.getType()) {
            case AudioDeviceInfo.TYPE_BUILTIN_MIC: return "Phone's own microphone";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: return "Plugged-in microphone";
            case AudioDeviceInfo.TYPE_USB_DEVICE: case AudioDeviceInfo.TYPE_USB_HEADSET: return "USB microphone: " + d.getProductName();
            default: return "Bluetooth: " + d.getProductName();
        }
    }

    @SuppressWarnings("deprecation")
    private void record() {
        if (film != null || session == null) { problem = session == null ? "The camera is still starting. Try again in a moment." : problem; return; }
        if (getFilesDir().getUsableSpace() < 400_000_000L) { problem = "This phone is nearly full. Delete some things first."; return; }
        problem = ""; saved = "";
        try {
            File file = new File(getFilesDir(), new java.text.SimpleDateFormat("'Video' yyyy-MM-dd HH.mm.ss", Locale.US).format(new Date()) + ".mp4");
            Film f = new Film(file, recordTurn = turn());
            AudioDeviceInfo with = null; for (AudioDeviceInfo d : mics()) if (d.getId() == mic) with = d;
            boolean bt = with != null && (with.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || with.getType() == 26);
            if (bt) {
                AudioManager am = getSystemService(AudioManager.class);
                // A Bluetooth microphone only wakes up when asked, as for a phone call.
                if (Build.VERSION.SDK_INT >= 31) { for (AudioDeviceInfo d : am.getAvailableCommunicationDevices()) if (d.getType() == with.getType()) { am.setCommunicationDevice(d); break; } }
                else { am.setMode(AudioManager.MODE_IN_COMMUNICATION); am.startBluetoothSco(); am.setBluetoothScoOn(true); }
            }
            f.listen(with, bt);
            film = f; lastCount = 0; lastGrew = SystemClock.elapsedRealtime();
            if (!single) { request.addTarget(big); apply(); whole(best); } else whole(encoder);
            Engine.log("recording, single=" + single + " turn=" + recordTurn + " mic=" + (with == null ? "default" : nameOf(with)), null);
        } catch (Exception e) { film = null; fail("Recording could not start.", e); }
    }
    private long lastCount, lastGrew;
    private void quiet() { AudioManager am = getSystemService(AudioManager.class); if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice(); else { am.stopBluetoothSco(); am.setBluetoothScoOn(false); am.setMode(AudioManager.MODE_NORMAL); } }

    /** Ends the recording, if there is one, and puts it in the gallery. The live picture goes on meanwhile. */
    private void finish() {
        Film f = film;
        if (f == null) return;
        f.stop(); tail = f; film = null; saving = true;
        Thread t = new Thread(() -> {
            String say = "", where = "";
            long n = 0, secs = f.seconds(), size = 0;
            try {
                f.catchUp(); tail = null;
                // Only now may the encoder rest: it gives up its last pictures when newer ones come behind them.
                work.post(() -> { if (!single && film == null && big != null && request != null && session != null && camera != null) { request.removeTarget(big); apply(); } });
                boolean good = f.end(); n = f.pictures(); size = f.file.length();
                if (good) { where = Phone.keep(this, f.file); say = f.trouble; }
                // Never thrown away without a word.
                else { say = n == 0 ? "Nothing was recorded: the camera gave no picture. Press Record again." : "The recording could not be finished. It is kept on this phone: make a report for Joshua."; if (n == 0) f.file.delete(); }
            } catch (Exception e) { Engine.log("keep", e); say = "The video could not be put in the gallery. It is kept on this phone: make a report for Joshua."; }
            Engine.log("recorded " + secs + "s, " + n + " pictures, " + size / 1000 + " KB, in gallery: " + !where.isEmpty(), null);
            quiet(); saved = where; if (!say.isEmpty()) problem = say; saving = false;
        }, "saving");
        keeping = t; t.start();
    }
    private volatile Thread keeping;

    void command(JSONObject c) {
        work.post(() -> {
            try {
                double v = c.optDouble("value");
                switch (c.optString("do")) {
                    case "record": if (!busy && !saving) record(); break;
                    case "stop": finish(); break;
                    case "flip": if (film == null && !busy) { busy = true; front = !front; if (camera != null) camera.close(); camera = null; session = null; endBest(); endLive(); clock = Long.MIN_VALUE; open(); } break;
                    case "zoom": zoom = (float) Math.max(1, Math.min(maxZoom(), v)); if (session != null) apply(); break;
                    case "light": light = v > 0; if (session != null) apply(); break;
                    case "mic": if (film == null) mic = (int) v; break;
                }
            } catch (Exception e) { android.util.Log.e(Engine.TAG, "command", e); }
            report();
        });
    }
    private void report() {
        try {
            JSONArray l = new JSONArray(); List<AudioDeviceInfo> m = mics(); boolean there = false;
            for (AudioDeviceInfo d : m) { l.put(new JSONObject().put("id", d.getId()).put("name", nameOf(d))); there |= d.getId() == mic; }
            if (!there && film == null) mic = m.isEmpty() ? 0 : m.get(0).getId();
            Boolean flash = about == null ? null : about.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
            Film f = film; int level = f == null ? 0 : (int) Math.min(100, Math.max(0, 100 + 40 * Math.log10(Math.max(1, f.loud()) / 32767.0)));
            String now = f != null && !f.trouble.isEmpty() ? f.trouble : problem;
            Engine.get(this).tell("camera", new JSONObject().put("recording", f != null).put("saving", saving).put("seconds", f == null ? 0 : f.seconds()).put("mics", l).put("mic", mic).put("front", front).put("zoom", Math.round(zoom * 10) / 10.0).put("maxZoom", maxZoom())
                    .put("light", light).put("hasLight", flash != null && flash).put("turn", f != null ? recordTurn : turn()).put("level", level).put("saved", saved).put("problem", now));
        } catch (JSONException ignored) { }
    }
    private final Runnable tell = new Runnable() { @Override public void run() { if (closed) return; report();
        long t = SystemClock.elapsedRealtime(); Film f = film;
        if (f != null) { long n = f.pictures(); if (n > lastCount) { lastCount = n; lastGrew = t; } }
        // Nothing coming out any more: save what there is and start the camera again, rather than sit frozen.
        if (camera != null && session != null && (t - lastPicture > 5000 || f != null && t - lastGrew > 6000)) { Engine.log("camera silent, picture " + (t - lastPicture) + " ms, film " + (f == null ? "-" : t - lastGrew + " ms"), null); lastPicture = lastGrew = t; again("The camera stopped. Starting it again…"); }
        work.postDelayed(this, 700); } };

    @Override public void onDestroy() {
        on = null; closed = true;
        if (tilt != null) tilt.disable();
        ShareService.wholePicture = null;
        if (sender != null) sender.over = true;
        if (work != null) work.post(() -> { finish(); Thread k = keeping; for (int i = 0; i < 700 && tail != null; i++) SystemClock.sleep(40); if (camera != null) camera.close(); endBest(); endLive(); if (k != null) try { k.join(60_000); } catch (InterruptedException ignored) { } codecs.quitSafely(); worker.quitSafely(); main.post(() -> { if (awake != null && awake.isHeld()) awake.release(); }); });
        else if (awake != null && awake.isHeld()) awake.release();
        super.onDestroy();
    }
}
