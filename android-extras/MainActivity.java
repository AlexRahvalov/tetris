package com.alexrahvalov.tetris;

import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final int PAPER_BG = Color.parseColor("#F2EEE4");
    private static volatile String pendingDeepLink = null;

    public static synchronized String consumePendingDeepLink() {
        String url = pendingDeepLink;
        pendingDeepLink = null;
        return url;
    }

    public void applySystemBarsTheme(final String hexColor, final boolean lightBars) {
        runOnUiThread(() -> {
            try {
                int color = Color.parseColor(hexColor);
                getWindow().setStatusBarColor(color);
                getWindow().setNavigationBarColor(color);

                View decorView = getWindow().getDecorView();
                decorView.setBackgroundColor(color);

                View content = findViewById(android.R.id.content);
                if (content != null) {
                    content.setBackgroundColor(color);
                }
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().setBackgroundColor(color);
                }

                WindowInsetsControllerCompat controller =
                        WindowCompat.getInsetsController(getWindow(), decorView);
                if (controller != null) {
                    controller.setAppearanceLightStatusBars(lightBars);
                    controller.setAppearanceLightNavigationBars(lightBars);
                }
            } catch (Exception ignored) {
                // ignore malformed color
            }
        });
    }

    private void captureDeepLinkIntent(Intent intent, boolean dispatchToWebView) {
        if (intent == null) return;
        Uri data = intent.getData();
        if (data == null) return;
        String scheme = data.getScheme() != null ? data.getScheme().toLowerCase() : "";
        String host = data.getHost() != null ? data.getHost().toLowerCase() : "";
        boolean isAppDomain =
                (("https".equals(scheme) || "http".equals(scheme))
                        && "tetris.rahvalov.by".equals(host))
                        || "tetris".equals(scheme);
        if (!isAppDomain) return;

        final String url = data.toString();
        synchronized (MainActivity.class) {
            pendingDeepLink = url;
        }

        if (dispatchToWebView && getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.post(() -> webView.evaluateJavascript(
                    "(window.__onAndroidDeepLink ? window.__onAndroidDeepLink("
                            + JSONObject.quote(url)
                            + ") : null)",
                    null
            ));
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppUpdaterPlugin.class);
        super.onCreate(savedInstanceState);

        captureDeepLinkIntent(getIntent(), false);

        // Match system status & navigation bars to the game's warm paper ground (#F2EEE4)
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setStatusBarColor(PAPER_BG);
        getWindow().setNavigationBarColor(PAPER_BG);

        View decorView = getWindow().getDecorView();
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), decorView);
        if (controller != null) {
            controller.setAppearanceLightStatusBars(true);
            controller.setAppearanceLightNavigationBars(true);
        }

        // Apply real system bar & cutout insets so Android virtual buttons never overlap UI
        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(PAPER_BG);
            ViewCompat.setOnApplyWindowInsetsListener(content, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                        WindowInsetsCompat.Type.systemBars()
                                | WindowInsetsCompat.Type.displayCutout()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
            ViewCompat.requestApplyInsets(content);
        }

        // Intercept Android hardware/gesture Back button and delegate to JS screen router
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView == null) {
                    moveTaskToBack(true);
                    return;
                }
                webView.evaluateJavascript(
                        "(window.__handleAndroidBack ? window.__handleAndroidBack() : 'exit')",
                        result -> {
                            if (result == null || result.contains("exit")) {
                                runOnUiThread(() -> moveTaskToBack(true));
                            }
                        }
                );
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureDeepLinkIntent(intent, true);
    }
}
