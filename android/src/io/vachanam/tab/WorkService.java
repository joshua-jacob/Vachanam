package io.vachanam.tab;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.os.*;

/** Keeps a video going while he does other things, and shows how far it is. */
public final class WorkService extends Service {
    private PowerManager.WakeLock awake;
    @Override public IBinder onBind(Intent i) { return null; }
    private static Notification note(Context c, String title, String text, int percent) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("work", "Making a video", NotificationManager.IMPORTANCE_LOW));
        nm.createNotificationChannel(new NotificationChannel("done", "Video finished", NotificationManager.IMPORTANCE_DEFAULT));
        Notification.Builder b = new Notification.Builder(c, percent < 0 ? "done" : "work").setSmallIcon(android.R.drawable.ic_media_play).setContentTitle(title).setContentText(text)
                .setContentIntent(PendingIntent.getActivity(c, 0, new Intent(c, MainActivity.class), PendingIntent.FLAG_IMMUTABLE));
        return (percent < 0 ? b.setAutoCancel(true) : b.setOngoing(true).setOnlyAlertOnce(true).setProgress(100, percent, percent == 0)).build();
    }
    static void show(Context c, String title, int percent) { c.getSystemService(NotificationManager.class).notify(2, note(c, "Making captions: " + percent + "%", title, percent)); }
    static void finished(Context c, String title, boolean ok) { c.getSystemService(NotificationManager.class).notify(3, note(c, ok ? "Your video is ready" : "The video did not finish", title, -1)); }
    @Override public int onStartCommand(Intent i, int f, int id) {
        Notification n = note(this, "Making captions", "", 0);
        if (Build.VERSION.SDK_INT >= 35) startForeground(2, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING);
        else if (Build.VERSION.SDK_INT >= 29) startForeground(2, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(2, n);
        if (awake == null) { awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vachanam:work"); awake.acquire(6 * 3600_000L); }
        return START_NOT_STICKY;
    }
    /** Android allows six hours a day. What is done is saved, and it carries on when the app is opened. */
    @Override public void onTimeout(int startId, int type) { stopSelf(); }
    @Override public void onDestroy() { if (awake != null && awake.isHeld()) awake.release(); getSystemService(NotificationManager.class).cancel(2); super.onDestroy(); }
}
