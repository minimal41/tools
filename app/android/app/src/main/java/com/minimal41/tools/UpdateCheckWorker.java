package com.minimal41.tools;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/**
 * アプリ本体（APK）の新しい版を、アプリを開いていなくても確かめて通知で知らせる。
 *
 * 約 12 時間おき（通信できるとき）に web.json を見て、いまのアプリより新しい APK があれば
 * 「Tools の新しいバージョンがあります」と通知する（同じ版は 1 回だけ）。
 * 通知を押すと Tools のホームが開き、そのままダウンロードとインストールに進む。
 */
public class UpdateCheckWorker extends Worker {

    private static final String WORK_NAME = "app-update-check";
    private static final String CHANNEL = "app_update";
    private static final int NOTIFICATION_ID = 4101;
    private static final String MANIFEST = "https://github.com/minimal41/tools/releases/download/android-latest/web.json";

    public UpdateCheckWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    /** アプリの起動時に呼ぶ（すでに予定があればそのまま） */
    static void schedule(Context context) {
        try {
            PeriodicWorkRequest req = new PeriodicWorkRequest.Builder(UpdateCheckWorker.class, 12, TimeUnit.HOURS)
                .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setInitialDelay(1, TimeUnit.HOURS)
                .build();
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, req);
        } catch (Exception ignored) {}
    }

    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        try {
            JSONObject m = AppUpdatePlugin.fetchManifest(MANIFEST);
            if (AppUpdatePlugin.isApkNewer(m, AppUpdatePlugin.bundledApkHash(ctx))) notify(ctx, m);
        } catch (Exception ignored) {
            // 通信できなければ次の回に
        }
        return Result.success();
    }

    private static void notify(Context ctx, JSONObject m) {
        String hash = m.optString("apkHash", "");
        SharedPreferences p = ctx.getSharedPreferences("app_update", Context.MODE_PRIVATE);
        if (hash.equals(p.getString("notified_apk", ""))) return; // この版はもう知らせた
        if (!NotificationManagerCompat.from(ctx).areNotificationsEnabled()) return; // 通知が許可されていない（アプリ内の案内だけ）

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "アプリの更新", NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription("Tools の新しいバージョンが出たときのお知らせ");
            ctx.getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
        Intent open = new Intent(ctx, MainActivity.class);
        open.setAction("com.minimal41.tools.UPDATE_APP");
        open.putExtra(MainActivity.EXTRA_OPEN, "update");
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx, 2, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        String name = m.optString("versionName", "");
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_tools)
            .setColor(0xFF191970)
            .setContentTitle("Tools の新しいバージョンがあります")
            .setContentText(name.isEmpty() ? "タップして更新してください" : "バージョン " + name + "　タップして更新してください")
            .setContentIntent(pi)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT);
        try {
            NotificationManagerCompat.from(ctx).notify(NOTIFICATION_ID, b.build());
            p.edit().putString("notified_apk", hash).apply();
        } catch (SecurityException ignored) {}
    }
}
