package com.minimal41.tools;

import android.content.Context;
import android.content.SharedPreferences;
import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 曲間の無音を詰める。
 *
 * 曲の頭（最初の 5 秒）と終わり（最後の 8 秒）だけをデコードして、無音（-50 dB 未満が 0.15 秒以上）の長さを調べ、
 * これから鳴る曲には「切り出し」（ClippingConfiguration）を付けて、頭と終わりの無音を飛ばす。
 * いま鳴っている曲の終わりは、無音が始まったところで次の曲へ進める。曲の途中の無音はそのまま。
 * 結果は曲ごとに覚えておく（SharedPreferences "silence_trims"）。
 */
final class SilenceTrimmer implements Player.Listener {

    private static final float LEVEL = 0.00316f;        // -50 dB
    private static final long MIN_SILENCE_US = 150_000;
    private static final long HEAD_US = 5_000_000;
    private static final long TAIL_US = 8_000_000;
    private static final String PREFS = "silence_trims";
    static final String PREF_ON = "trim_silence_on";

    /** 頭の無音の終わり・終わりの無音の始まり（ミリ秒。無ければ 0 / C.TIME_END_OF_SOURCE） */
    static final class Trim {
        final long startMs;
        final long endMs;

        Trim(long startMs, long endMs) {
            this.startMs = startMs;
            this.endMs = endMs;
        }

        boolean isNone() {
            return startMs <= 0 && endMs == C.TIME_END_OF_SOURCE;
        }
    }

    private final Context context;
    private final Player player;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Set<String> pending = new HashSet<>();
    private boolean on;

    private final Runnable watch = new Runnable() {
        @Override
        public void run() {
            watchEnd();
            if (player.isPlaying()) main.postDelayed(this, 40);
        }
    };

    SilenceTrimmer(Context context, Player player) {
        this.context = context.getApplicationContext();
        this.player = player;
        this.on = prefs(context).getBoolean(PREF_ON, true);
        player.addListener(this);
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    void release() {
        main.removeCallbacks(watch);
        player.removeListener(this);
        worker.shutdownNow();
    }

    /** オン・オフ（オフにすると、これから鳴る曲の切り出しを外す） */
    void setEnabled(boolean enabled) {
        on = enabled;
        prefs(context).edit().putBoolean(PREF_ON, enabled).apply();
        int cur = player.getCurrentMediaItemIndex();
        for (int i = 0; i < player.getMediaItemCount(); i++) {
            if (i == cur) continue;
            MediaItem item = player.getMediaItemAt(i);
            if (enabled) prepare(i, item);
            else if (isClipped(item)) player.replaceMediaItem(i, item.buildUpon().setClippingConfiguration(MediaItem.ClippingConfiguration.UNSET).build());
        }
    }

    @Override
    public void onEvents(Player p, Player.Events events) {
        if (events.containsAny(Player.EVENT_MEDIA_ITEM_TRANSITION, Player.EVENT_TIMELINE_CHANGED, Player.EVENT_SHUFFLE_MODE_ENABLED_CHANGED)) {
            if (on) prepareUpcoming();
        }
        if (events.contains(Player.EVENT_IS_PLAYING_CHANGED)) {
            main.removeCallbacks(watch);
            if (p.isPlaying()) main.post(watch);
        }
    }

    /** これから鳴る 2 曲を調べて、切り出しを付ける（いまの曲は、終わりの無音を見張るために調べるだけ） */
    private void prepareUpcoming() {
        int idx = player.getCurrentMediaItemIndex();
        MediaItem cur = player.getCurrentMediaItem();
        if (idx < 0 || cur == null) return;
        analyzeLater(cur, null);
        int repeat = player.getRepeatMode() == Player.REPEAT_MODE_ONE ? Player.REPEAT_MODE_OFF : player.getRepeatMode();
        int next = player.getNextMediaItemIndex();
        for (int k = 0; k < 2 && next >= 0 && next != idx; k++) {
            prepare(next, player.getMediaItemAt(next));
            next = player.getCurrentTimeline().getNextWindowIndex(next, repeat, player.getShuffleModeEnabled());
        }
    }

    private void prepare(int index, MediaItem item) {
        if (isClipped(item)) return;
        Trim t = cached(item);
        if (t != null) {
            apply(index, item, t);
            return;
        }
        analyzeLater(item, index);
    }

    private void analyzeLater(MediaItem item, @Nullable Integer index) {
        String key = key(item);
        if (key == null || cached(item) != null || !pending.add(key)) return;
        final Uri uri = item.localConfiguration.uri;
        worker.execute(() -> {
            Trim t = analyze(context, uri);
            store(key, t);
            main.post(() -> {
                pending.remove(key);
                if (!on || index == null) return;
                // その間に並びが変わっていなければ付ける
                if (index < player.getMediaItemCount() && index != player.getCurrentMediaItemIndex()) {
                    MediaItem now = player.getMediaItemAt(index);
                    if (key.equals(key(now)) && !isClipped(now)) apply(index, now, t);
                }
            });
        });
    }

    private void apply(int index, MediaItem item, Trim t) {
        if (t.isNone() || index == player.getCurrentMediaItemIndex()) return;
        MediaItem.ClippingConfiguration.Builder c = new MediaItem.ClippingConfiguration.Builder().setStartPositionMs(Math.max(0, t.startMs));
        if (t.endMs != C.TIME_END_OF_SOURCE) c.setEndPositionMs(t.endMs);
        player.replaceMediaItem(index, item.buildUpon().setClippingConfiguration(c.build()).build());
    }

    /** いま鳴っている曲（切り出しが付いていない）の終わりの無音に入ったら次の曲へ */
    private void watchEnd() {
        if (!on || !player.isPlaying()) return;
        MediaItem item = player.getCurrentMediaItem();
        if (item == null || isClipped(item)) return;
        Trim t = cached(item);
        if (t == null || t.endMs == C.TIME_END_OF_SOURCE) return;
        if (player.getCurrentPosition() < t.endMs) return;
        if (player.getRepeatMode() == Player.REPEAT_MODE_ONE) {
            player.seekTo(Math.max(0, t.startMs));
        } else if (player.hasNextMediaItem()) {
            player.seekToNextMediaItem();
        }
    }

    private static boolean isClipped(MediaItem item) {
        MediaItem.ClippingConfiguration c = item.clippingConfiguration;
        return c.startPositionMs > 0 || c.endPositionMs != C.TIME_END_OF_SOURCE;
    }

    @Nullable
    private static String key(MediaItem item) {
        return item.localConfiguration != null ? item.localConfiguration.uri.toString() : null;
    }

    @Nullable
    private Trim cached(MediaItem item) {
        String key = key(item);
        if (key == null) return null;
        String v = prefs(context).getString(key, null);
        if (v == null) return null;
        String[] p = v.split(",");
        try {
            return new Trim(Long.parseLong(p[0]), Long.parseLong(p[1]));
        } catch (Exception e) {
            return null;
        }
    }

    private void store(String key, Trim t) {
        prefs(context).edit().putString(key, t.startMs + "," + t.endMs).apply();
    }

    /* ---------------- 解析 ---------------- */

    /** 頭と終わりの無音を調べる（失敗したら「詰めない」） */
    static Trim analyze(Context ctx, Uri uri) {
        long start = 0;
        long end = C.TIME_END_OF_SOURCE;
        try {
            long durationUs = durationUs(ctx, uri);
            long first = scan(ctx, uri, 0, HEAD_US, true);
            if (first >= MIN_SILENCE_US && first < HEAD_US) start = (first - 20_000) / 1000;
            if (durationUs > 0) {
                long from = Math.max(0, durationUs - TAIL_US);
                long last = scan(ctx, uri, from, Long.MAX_VALUE, false);
                if (last >= 0 && durationUs - last >= MIN_SILENCE_US) {
                    long e = (last + 50_000) / 1000;
                    if (e > start + 1000) end = e;
                }
            }
        } catch (Exception ignored) {
            return new Trim(0, C.TIME_END_OF_SOURCE);
        }
        return new Trim(Math.max(0, start), end);
    }

    private static long durationUs(Context ctx, Uri uri) throws Exception {
        MediaExtractor ex = new MediaExtractor();
        try {
            ex.setDataSource(ctx, uri, null);
            int track = audioTrack(ex);
            if (track < 0) return 0;
            MediaFormat f = ex.getTrackFormat(track);
            return f.containsKey(MediaFormat.KEY_DURATION) ? f.getLong(MediaFormat.KEY_DURATION) : 0;
        } finally {
            ex.release();
        }
    }

    private static int audioTrack(MediaExtractor ex) {
        for (int i = 0; i < ex.getTrackCount(); i++) {
            String mime = ex.getTrackFormat(i).getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith("audio/")) return i;
        }
        return -1;
    }

    /**
     * fromUs から untilUs までをデコードして、
     * findFirst＝true なら最初に音がある時刻、false なら最後に音がある時刻（マイクロ秒）を返す。無ければ findFirst で untilUs、そうでなければ -1。
     */
    private static long scan(Context ctx, Uri uri, long fromUs, long untilUs, boolean findFirst) throws Exception {
        MediaExtractor ex = new MediaExtractor();
        MediaCodec codec = null;
        long result = findFirst ? untilUs : -1;
        try {
            ex.setDataSource(ctx, uri, null);
            int track = audioTrack(ex);
            if (track < 0) return result;
            ex.selectTrack(track);
            MediaFormat format = ex.getTrackFormat(track);
            if (fromUs > 0) ex.seekTo(fromUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
            codec = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME));
            codec.configure(format, null, null, 0);
            codec.start();
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            int sampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            int channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            boolean floatPcm = false;
            boolean inputDone = false;
            long deadline = System.currentTimeMillis() + 8000;
            while (System.currentTimeMillis() < deadline) {
                if (!inputDone) {
                    int in = codec.dequeueInputBuffer(10_000);
                    if (in >= 0) {
                        ByteBuffer buf = codec.getInputBuffer(in);
                        int size = buf != null ? ex.readSampleData(buf, 0) : -1;
                        long t = ex.getSampleTime();
                        if (size < 0 || t > untilUs) {
                            codec.queueInputBuffer(in, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            codec.queueInputBuffer(in, 0, size, t, 0);
                            ex.advance();
                        }
                    }
                }
                int out = codec.dequeueOutputBuffer(info, 10_000);
                if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat of = codec.getOutputFormat();
                    if (of.containsKey(MediaFormat.KEY_SAMPLE_RATE)) sampleRate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) channels = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    if (of.containsKey(MediaFormat.KEY_PCM_ENCODING)) floatPcm = of.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT;
                    continue;
                }
                if (out < 0) continue;
                ByteBuffer pcm = codec.getOutputBuffer(out);
                if (pcm != null && info.size > 0 && info.presentationTimeUs >= fromUs - 200_000) {
                    pcm.position(info.offset);
                    pcm.limit(info.offset + info.size);
                    pcm.order(ByteOrder.nativeOrder());
                    int frames = info.size / ((floatPcm ? 4 : 2) * Math.max(1, channels));
                    for (int f = 0; f < frames; f++) {
                        boolean loud = false;
                        for (int c = 0; c < channels; c++) {
                            float v = floatPcm ? pcm.getFloat() : pcm.getShort() / 32768f;
                            if (Math.abs(v) > LEVEL) loud = true;
                        }
                        if (loud) {
                            long t = info.presentationTimeUs + (long) f * 1_000_000L / sampleRate;
                            if (findFirst) {
                                codec.releaseOutputBuffer(out, false);
                                return t;
                            }
                            result = t;
                        }
                    }
                }
                codec.releaseOutputBuffer(out, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) break;
            }
            return result;
        } finally {
            if (codec != null) {
                try {
                    codec.stop();
                } catch (Exception ignored) {}
                codec.release();
            }
            ex.release();
        }
    }
}
