package com.minimal41.tools;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /** ウィジェットや通知から開いたとき、最初に出すページ（"music"） */
    static final String EXTRA_OPEN = "com.minimal41.tools.OPEN";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // アプリ独自のプラグイン（音楽の一覧・再生）
        registerPlugin(MusicLibraryPlugin.class);
        registerPlugin(MusicPlayerPlugin.class);
        registerPlugin(AppUpdatePlugin.class); // ページの自動更新
        super.onCreate(savedInstanceState);
        openFromIntent(getIntent());
        // アプリ本体の新しい版を、ときどき裏で確かめて通知する
        UpdateCheckWorker.schedule(this);

        // 戻るボタン：ページの履歴があれば戻る。なければアプリを閉じずに裏へ回す（音楽はそのまま流れる）
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    moveTaskToBack(true);
                }
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openFromIntent(intent);
    }

    /**
     * ウィジェット・再生の通知から開いたときは Music のページを出す（すでに開いていればそのまま）。
     * 更新の通知から開いたときは Tools のホームを出し、そのまま更新に進む（?app-update=1）。
     */
    private void openFromIntent(Intent intent) {
        if (intent == null || getBridge() == null) return;
        String open = intent.getStringExtra(EXTRA_OPEN);
        WebView webView = getBridge().getWebView();
        if ("update".equals(open)) {
            intent.removeExtra(EXTRA_OPEN);
            webView.post(() -> webView.loadUrl(getBridge().getLocalUrl() + "/index.html?app-update=1"));
            return;
        }
        if (!"music".equals(open)) return;
        intent.removeExtra(EXTRA_OPEN);
        webView.post(() -> {
            String url = webView.getUrl();
            if (url != null && url.contains("/music/")) return;
            webView.loadUrl(getBridge().getLocalUrl() + "/music/index.html");
        });
    }
}
