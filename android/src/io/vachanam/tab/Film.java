package io.vachanam.tab;

import android.annotation.SuppressLint;
import android.media.*;
import java.io.File;
import java.nio.ByteBuffer;
import java.util.*;

/**
 * One recording. It only listens: the camera and its encoder are already running and do not change when a
 * recording starts or ends. The sound has a thread of its own, so a slow microphone cannot hold up the picture.
 */
final class Film {
    private static final int RATE = 48_000;
    private static final class Sample { final boolean video, key; final byte[] data; final long at; Sample(boolean v, boolean k, byte[] d, long a) { video = v; key = k; data = d; at = a; } }

    final File file;
    private final MediaMuxer out;
    private final List<Sample> early = new ArrayList<>();
    private final long began = System.nanoTime();
    private MediaFormat picture, sound;
    private int v = -1, a = -1;
    private long first = -1, lastV = -1, lastA = -1, wrote;
    private boolean started, ended, noSound;
    private volatile boolean listening = true;
    /** Stop was pressed then. Pictures taken before it may still be on their way out of the encoder. */
    private volatile long until = Long.MAX_VALUE, lastCame;
    private volatile boolean caughtUp;
    private volatile int loud;
    volatile String trouble = "";
    private Thread ear;

    Film(File f, int turn) throws java.io.IOException { file = f; out = new MediaMuxer(f.getPath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4); out.setOrientationHint(turn); }

    /** Times are in microseconds on System.nanoTime's clock. */
    synchronized void video(MediaFormat f, byte[] d, long at, boolean key) {
        lastCame = System.nanoTime();
        if (at > until) { caughtUp = true; return; }
        if (ended || (first < 0 && !key)) return;
        if (first < 0) first = at;
        picture = f;
        put(new Sample(true, key, d, at));
    }
    private synchronized void audio(MediaFormat f, byte[] d, long at) { if (ended || at > until) return; sound = f; put(new Sample(false, true, d, at)); }

    private void put(Sample s) {
        if (!started) {
            early.add(s);
            // Wait a little for the microphone, but never lose the picture because of it.
            boolean late = System.nanoTime() - began > 2_500_000_000L;
            if (picture == null || (sound == null && !noSound && !late)) return;
            v = out.addTrack(picture);
            if (sound != null) a = out.addTrack(sound); else if (trouble.isEmpty()) trouble = "There is no sound in this recording: the microphone did not answer.";
            out.start(); started = true;
            for (Sample e : early) write(e);
            early.clear();
        } else write(s);
    }
    private void write(Sample s) {
        int track = s.video ? v : a;
        long at = s.at - first;
        if (track < 0 || at < 0) return;
        // Each track's times must only go forwards.
        if (s.video) { if (at <= lastV) at = lastV + 1; lastV = at; } else { if (at <= lastA) at = lastA + 1; lastA = at; }
        MediaCodec.BufferInfo b = new MediaCodec.BufferInfo();
        b.set(0, s.data.length, at, s.key && s.video ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0);
        out.writeSampleData(track, ByteBuffer.wrap(s.data), b);
        if (s.video) wrote++;
    }
    synchronized long seconds() { return first < 0 ? 0 : Math.max(0, Math.min(until, System.nanoTime() / 1000) - first) / 1_000_000; }
    void stop() { until = lastCame = System.nanoTime() / 1000; lastCame *= 1000; }
    synchronized long pictures() { return wrote; }
    int loud() { int l = loud; loud = 0; return l; }

    void catchUp() {
        // Let the encoder catch up: a slow phone can be seconds behind what was filmed, most of all in its first
        // recording. The camera is still feeding it, so it does get there; these limits are for one that has died.
        for (long t = System.nanoTime(); !caughtUp && System.nanoTime() - lastCame < 5_000_000_000L && System.nanoTime() - t < 25_000_000_000L; ) try { Thread.sleep(40); } catch (InterruptedException e) { break; }
    }

    /** True when there is a playable video in the file. */
    boolean end() {
        listening = false;
        if (ear != null) try { ear.join(1500); } catch (InterruptedException ignored) { }
        synchronized (this) {
            if (ended) return false;
            // A very short recording may end before the microphone has said anything.
            if (!started && picture != null) { noSound = sound == null; List<Sample> all = new ArrayList<>(early); early.clear(); for (Sample s : all) put(s); }
            ended = true;
            boolean good = false;
            try { if (started && wrote > 0) { out.stop(); good = true; } } catch (RuntimeException e) { Engine.log("film end", e); }
            try { out.release(); } catch (RuntimeException e) { Engine.log("film release", e); }
            return good;
        }
    }

    @SuppressLint("MissingPermission")
    void listen(AudioDeviceInfo with, boolean bluetooth) {
        ear = new Thread(() -> {
            AudioRecord r = null; MediaCodec c = null;
            try {
                int min = Math.max(AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT), 8192);
                r = new AudioRecord(bluetooth ? MediaRecorder.AudioSource.MIC : MediaRecorder.AudioSource.CAMCORDER, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, min * 4);
                if (r.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("microphone not ready");
                if (with != null) r.setPreferredDevice(with);
                MediaFormat f = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, RATE, 1);
                f.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC); f.setInteger(MediaFormat.KEY_BIT_RATE, 128_000); f.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384);
                c = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
                c.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE); c.start();
                r.startRecording();
                if (r.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException("another app is using the microphone");
                byte[] b = new byte[4096];
                long heard = 0, zero = -1;
                MediaFormat is = null; MediaCodec.BufferInfo i = new MediaCodec.BufferInfo();
                for (boolean last = false, done = false; !done; ) {
                    if (!last) {
                        int n = r.read(b, 0, b.length);
                        if (n < 0) throw new IllegalStateException("microphone stopped: " + n);
                        long now = System.nanoTime() / 1000, long_ = n / 2 * 1_000_000L / RATE;
                        // Count samples rather than trust each reading, but follow the clock if it has drifted.
                        if (zero < 0 || Math.abs(zero + heard * 1_000_000L / RATE + long_ - now) > 120_000) { zero = now - long_; heard = 0; }
                        for (int k = 0; k + 1 < n; k += 32) { int s = Math.abs((short) ((b[k] & 255) | b[k + 1] << 8)); if (s > loud) loud = s; }
                        int q = c.dequeueInputBuffer(20_000);
                        if (q >= 0) { last = !listening; ByteBuffer x = c.getInputBuffer(q); x.clear(); x.put(b, 0, n); c.queueInputBuffer(q, 0, n, zero + heard * 1_000_000L / RATE, last ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0); }
                        heard += n / 2;
                    }
                    for (int q; (q = c.dequeueOutputBuffer(i, last ? 50_000 : 0)) != MediaCodec.INFO_TRY_AGAIN_LATER; ) {
                        if (q == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) is = c.getOutputFormat();
                        if (q < 0) continue;
                        if (i.size > 0 && (i.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) { byte[] d = new byte[i.size]; ByteBuffer o = c.getOutputBuffer(q); o.position(i.offset); o.get(d); audio(is, d, i.presentationTimeUs); }
                        c.releaseOutputBuffer(q, false);
                        if ((i.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) { done = true; break; }
                    }
                    if (last && !done && System.nanoTime() / 1000 - zero - heard * 1_000_000L / RATE > 1_000_000) done = true;
                }
            } catch (Exception e) {
                Engine.log("microphone", e);
                trouble = "The picture is recording, but there is no sound: another app may be using the microphone.";
                synchronized (Film.this) { noSound = true; }
            } finally {
                if (r != null) try { r.stop(); } catch (IllegalStateException ignored) { } finally { r.release(); }
                if (c != null) try { c.stop(); } catch (IllegalStateException ignored) { } finally { c.release(); }
            }
        }, "microphone");
        ear.start();
    }
}
