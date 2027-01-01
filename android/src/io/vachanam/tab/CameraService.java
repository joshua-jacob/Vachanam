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
    private HandlerThread worker;
    private Handler work;
    private Sender sender;
    private CameraManager manager;
    private CameraDevice camera;
    private CameraCaptureSession session;
    private CaptureRequest.Builder request;
    private CameraCharacteristics about;
    private MediaCodec encoder;
    private Surface small, big;
    private MediaRecorder recorder;
    private File file;
    private long began;
    private boolean front, light, busy, closed;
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
        manager = getSystemService(CameraManager.class);
        sender = new Sender(Engine.get(this).door); sender.start();
        ShareService.wholePicture = () -> work.post(() -> { try { if (encoder != null) { Bundle b = new Bundle(); b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0); encoder.setParameters(b); } } catch (IllegalStateException ignored) { } });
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
    private void fail(String text, Exception e) { android.util.Log.e(Engine.TAG, text, e); problem = text; busy = false; }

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
                @Override public void onDisconnected(CameraDevice c) { c.close(); camera = null; finish(); problem = "Another app is using the camera. Close it, then try again."; if (!closed) work.postDelayed(CameraService.this::open, 3000); }
                @Override public void onError(CameraDevice c, int e) { c.close(); camera = null; finish(); problem = "The camera stopped. Trying again…"; if (!closed) work.postDelayed(CameraService.this::open, 3000); }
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

    /** The live picture, and beside it the recording when there is one. */
    private void begin() {
        if (camera == null || closed) return;
        try {
            if (encoder == null) live();
            List<Surface> out = new ArrayList<>(); out.add(small); if (big != null) out.add(big);
            request = camera.createCaptureRequest(big != null ? CameraDevice.TEMPLATE_RECORD : CameraDevice.TEMPLATE_PREVIEW);
            for (Surface s : out) request.addTarget(s);
            request.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO);
            int[] af = about.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES);
            if (af != null) for (int a : af) if (a == CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO) request.set(CaptureRequest.CONTROL_AF_MODE, a);
            Range<Integer>[] fps = about.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
            if (fps != null) { Range<Integer> best = null; for (Range<Integer> x : fps) if (x.getUpper() == 30 && (best == null || x.getLower() < best.getLower())) best = x; if (best != null) request.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, best); }
            MediaRecorder r = recorder;
            camera.createCaptureSession(out, new CameraCaptureSession.StateCallback() {
                @Override public void onConfigured(CameraCaptureSession s) {
                    if (camera == null || closed) return;
                    session = s; apply();
                    if (r != null && r == recorder && began == 0) try { r.start(); began = SystemClock.elapsedRealtime(); saved = ""; } catch (Exception e) { fail("Recording could not start.", e); drop(); }
                    busy = false;
                }
                @Override public void onConfigureFailed(CameraCaptureSession s) { fail("The camera could not start.", null); if (big != null) { drop(); begin(); } }
            }, work);
        } catch (Exception e) { fail("The camera could not start.", e); }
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

    private void live() throws IOException {
        Size s = size(MediaCodec.class, 1280, 720);
        MediaFormat f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, s.getWidth(), s.getHeight());
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        f.setInteger(MediaFormat.KEY_BIT_RATE, 3_500_000); f.setInteger(MediaFormat.KEY_FRAME_RATE, 30); f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 4);
        if (Build.VERSION.SDK_INT >= 29) f.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        MediaCodec e = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        final byte[][] head = {new byte[0]};
        e.setCallback(new MediaCodec.Callback() {
            @Override public void onInputBufferAvailable(MediaCodec c, int i) { }
            @Override public void onOutputBufferAvailable(MediaCodec c, int i, MediaCodec.BufferInfo b) {
                try {
                    ByteBuffer o = c.getOutputBuffer(i); byte[] d = new byte[b.size]; o.position(b.offset); o.get(d); c.releaseOutputBuffer(i, false);
                    if (d.length == 0) return;
                    if ((b.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) { head[0] = d; return; }
                    boolean key = (b.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
                    if (key) { byte[] both = Arrays.copyOf(head[0], head[0].length + d.length); System.arraycopy(d, 0, both, head[0].length, d.length); d = both; }
                    sender.add(d, key);
                } catch (IllegalStateException ignored) { }
            }
            @Override public void onError(MediaCodec c, MediaCodec.CodecException x) { fail("The live picture stopped.", x); }
            @Override public void onOutputFormatChanged(MediaCodec c, MediaFormat x) { }
        }, work);
        e.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        small = e.createInputSurface(); e.start(); encoder = e;
    }
    private void endLive() { if (encoder != null) { try { encoder.stop(); } catch (IllegalStateException ignored) { } encoder.release(); encoder = null; } if (small != null) { small.release(); small = null; } }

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
        if (recorder != null || camera == null) return;
        if (getFilesDir().getUsableSpace() < 400_000_000L) { problem = "This phone is nearly full. Delete some things first."; return; }
        busy = true; problem = ""; began = 0;
        try {
            Size s = size(MediaRecorder.class, 1920, 1080);
            file = new File(getFilesDir(), new java.text.SimpleDateFormat("'Video' yyyy-MM-dd HH.mm.ss", Locale.US).format(new Date()) + ".mp4");
            MediaRecorder r = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(this) : new MediaRecorder();
            recorder = r;
            AudioDeviceInfo with = null; for (AudioDeviceInfo d : mics()) if (d.getId() == mic) with = d;
            AudioManager am = getSystemService(AudioManager.class);
            if (with != null && (with.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || with.getType() == 26)) {
                // A Bluetooth microphone only wakes up when asked, as for a phone call.
                if (Build.VERSION.SDK_INT >= 31) { for (AudioDeviceInfo d : am.getAvailableCommunicationDevices()) if (d.getType() == with.getType()) { am.setCommunicationDevice(d); break; } }
                else { am.setMode(AudioManager.MODE_IN_COMMUNICATION); am.startBluetoothSco(); am.setBluetoothScoOn(true); }
            }
            r.setAudioSource(MediaRecorder.AudioSource.CAMCORDER); r.setVideoSource(MediaRecorder.VideoSource.SURFACE);
            r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4); r.setOutputFile(file.getPath());
            r.setVideoEncoder(MediaRecorder.VideoEncoder.H264); r.setVideoSize(s.getWidth(), s.getHeight()); r.setVideoFrameRate(30); r.setVideoEncodingBitRate(s.getWidth() >= 1920 ? 16_000_000 : 9_000_000);
            r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC); r.setAudioSamplingRate(48_000); r.setAudioEncodingBitRate(192_000);
            r.setOrientationHint(recordTurn = turn());
            if (Build.VERSION.SDK_INT >= 28 && with != null) r.setPreferredDevice(with);
            r.setOnErrorListener((x, a, b) -> work.post(() -> { finish(); problem = "Recording stopped. What was recorded is kept."; begin(); }));
            r.prepare();
            big = r.getSurface();
            begin();
        } catch (Exception e) { fail("Recording could not start.", e); drop(); begin(); }
    }
    private void drop() { if (recorder != null) { recorder.reset(); recorder.release(); recorder = null; } big = null; began = 0; if (file != null) { file.delete(); file = null; } quiet(); }
    private void quiet() { AudioManager am = getSystemService(AudioManager.class); if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice(); else { am.stopBluetoothSco(); am.setBluetoothScoOn(false); am.setMode(AudioManager.MODE_NORMAL); } }
    /** Ends the recording, if there is one, and puts it in the gallery. */
    private void finish() {
        if (recorder == null) return;
        File f = file; boolean ok = began != 0;
        try { recorder.stop(); } catch (RuntimeException e) { ok = false; }
        recorder.release(); recorder = null; big = null; began = 0; file = null; quiet();
        if (!ok) { if (f != null) f.delete(); return; }
        try { saved = Phone.keep(this, f); } catch (IOException e) { fail("The video could not be put in the gallery. It is still on this phone: tell Joshua.", e); }
    }

    void command(JSONObject c) {
        work.post(() -> {
            try {
                double v = c.optDouble("value");
                switch (c.optString("do")) {
                    case "record": if (!busy) record(); break;
                    case "stop": if (recorder != null && !busy) { finish(); begin(); } break;
                    case "flip": if (recorder == null && !busy) { front = !front; if (session != null) session.close(); if (camera != null) camera.close(); camera = null; session = null; endLive(); open(); } break;
                    case "zoom": zoom = (float) Math.max(1, Math.min(maxZoom(), v)); if (session != null) apply(); break;
                    case "light": light = v > 0; if (session != null) apply(); break;
                    case "mic": if (recorder == null) mic = (int) v; break;
                }
            } catch (Exception e) { android.util.Log.e(Engine.TAG, "command", e); }
            report();
        });
    }
    private void report() {
        try {
            JSONArray l = new JSONArray(); List<AudioDeviceInfo> m = mics(); boolean there = false;
            for (AudioDeviceInfo d : m) { l.put(new JSONObject().put("id", d.getId()).put("name", nameOf(d))); there |= d.getId() == mic; }
            if (!there && recorder == null) mic = m.isEmpty() ? 0 : m.get(0).getId();
            Boolean flash = about == null ? null : about.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
            int level = 0; try { if (recorder != null && began != 0) level = (int) Math.min(100, Math.max(0, 100 + 20 * Math.log10(Math.max(1, recorder.getMaxAmplitude()) / 32767.0) * 2)); } catch (IllegalStateException ignored) { }
            Engine.get(this).tell("camera", new JSONObject().put("recording", recorder != null).put("seconds", began == 0 ? 0 : (SystemClock.elapsedRealtime() - began) / 1000).put("mics", l).put("mic", mic).put("front", front).put("zoom", Math.round(zoom * 10) / 10.0).put("maxZoom", maxZoom())
                    .put("light", light).put("hasLight", flash != null && flash).put("turn", recorder != null ? recordTurn : turn()).put("level", level).put("saved", saved).put("problem", problem));
        } catch (JSONException ignored) { }
    }
    private final Runnable tell = new Runnable() { @Override public void run() { if (closed) return; report(); work.postDelayed(this, 700); } };

    @Override public void onDestroy() {
        on = null; closed = true;
        if (tilt != null) tilt.disable();
        ShareService.wholePicture = null;
        if (sender != null) sender.over = true;
        if (work != null) work.post(() -> { finish(); if (session != null) session.close(); if (camera != null) camera.close(); endLive(); worker.quitSafely(); });
        if (awake != null && awake.isHeld()) awake.release();
        super.onDestroy();
    }
}
