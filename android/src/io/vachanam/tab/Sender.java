package io.vachanam.tab;

import java.io.*;
import java.net.*;
import java.util.concurrent.*;

/** Carries pictures from Android's encoder to the engine, which passes them on. */
final class Sender extends Thread {
    private final String door;
    private final BlockingQueue<byte[]> queue = new ArrayBlockingQueue<>(90);
    private boolean waiting = true;
    volatile boolean over;
    Sender(String door) { super("sender"); this.door = door; }

    /** One message is: length (4 bytes), flags (1 byte), then H.264. */
    void add(byte[] h264, boolean key) {
        if (waiting && !key) return;
        waiting = false;
        int n = h264.length + 1;
        byte[] m = new byte[n + 4];
        m[0] = (byte) (n >>> 24); m[1] = (byte) (n >>> 16); m[2] = (byte) (n >>> 8); m[3] = (byte) n; m[4] = (byte) (key ? 1 : 0);
        System.arraycopy(h264, 0, m, 5, h264.length);
        if (!queue.offer(m)) { queue.clear(); waiting = true; Runnable r = ShareService.wholePicture; if (r != null) r.run(); }
    }
    @Override public void run() {
        while (!over) {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(Engine.AT + "/api/share/frames").openConnection();
                c.setDoOutput(true); c.setRequestMethod("POST"); c.setChunkedStreamingMode(1 << 15);
                c.setRequestProperty("Origin", Engine.AT); c.setRequestProperty("Cookie", "k=" + door);
                try (OutputStream o = c.getOutputStream()) {
                    while (!over) {
                        byte[] m = queue.poll(1, TimeUnit.SECONDS);
                        o.write(m == null ? new byte[]{0, 0, 0, 1, 0} : m);
                        if (queue.isEmpty()) o.flush();
                    }
                }
            } catch (InterruptedException e) { return;
            } catch (IOException e) { android.util.Log.w(Engine.TAG, "sender " + e); try { Thread.sleep(500); } catch (InterruptedException x) { return; } waiting = true; }
        }
    }
}
