package com.alexrahvalov.tetris;

import android.content.Context;
import android.content.Intent;
import android.content.pm.verify.domain.DomainVerificationManager;
import android.content.pm.verify.domain.DomainVerificationUserState;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {
    private static final String UPDATES_DIR = "updates";
    private final AtomicBoolean isDownloading = new AtomicBoolean(false);
    private static final String[] TELEGRAM_PACKAGES = new String[] {
            "org.telegram.messenger",
            "org.telegram.messenger.web",
            "org.thunderdog.challegram",
            "org.telegram.plus",
            "com.radolyn.ayugram",
            "nekox.messenger",
            "xyz.nextalone.nagram",
            "app.nicegram",
            "org.vidogram.messenger"
    };

    private File getUpdatesDir(Context context) {
        File dir = new File(context.getCacheDir(), UPDATES_DIR);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        return dir;
    }

    /**
     * Launches an installed Telegram client directly via tg:// (or Android 11+ non-browser App Link)
     * WITHOUT ever falling back automatically to a web browser.
     */
    @PluginMethod
    public void openTelegramLink(PluginCall call) {
        String tgUrl = call.getString("tgUrl", "");
        String httpsUrl = call.getString("httpsUrl", "");
        Context context = getContext();

        if ((tgUrl == null || tgUrl.trim().isEmpty()) && (httpsUrl == null || httpsUrl.trim().isEmpty())) {
            call.reject("Missing Telegram URL");
            return;
        }

        Uri tgUri = (tgUrl != null && !tgUrl.trim().isEmpty()) ? Uri.parse(tgUrl.trim()) : null;
        Uri httpsUri = (httpsUrl != null && !httpsUrl.trim().isEmpty()) ? Uri.parse(httpsUrl.trim()) : null;

        // 1. Explicit Telegram client package intents with tg:// URI
        if (tgUri != null) {
            for (String pkg : TELEGRAM_PACKAGES) {
                try {
                    Intent pkgIntent = new Intent(Intent.ACTION_VIEW, tgUri);
                    pkgIntent.setPackage(pkg);
                    pkgIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(pkgIntent);

                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("launchedApp", true);
                    ret.put("method", "package:" + pkg);
                    call.resolve(ret);
                    return;
                } catch (Exception ignored) {
                    // Try next package
                }
            }

            // 2. Generic tg:// scheme handler (any custom Telegram fork)
            try {
                Intent tgIntent = new Intent(Intent.ACTION_VIEW, tgUri);
                tgIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(tgIntent);

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("launchedApp", true);
                ret.put("method", "scheme:tg");
                call.resolve(ret);
                return;
            } catch (Exception ignored) {
                // Fall through to non-browser App Link attempt
            }
        }

        // 3. Android 11+ verified App Link strictly excluding browsers
        if (httpsUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                Intent appLinkIntent = new Intent(Intent.ACTION_VIEW, httpsUri);
                appLinkIntent.addCategory(Intent.CATEGORY_BROWSABLE);
                appLinkIntent.addFlags(
                        Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REQUIRE_NON_BROWSER
                );
                context.startActivity(appLinkIntent);

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("launchedApp", true);
                ret.put("method", "applink:non_browser");
                call.resolve(ret);
                return;
            } catch (Exception ignored) {
                // Do NOT open browser automatically
            }
        }

        JSObject ret = new JSObject();
        ret.put("ok", false);
        ret.put("launchedApp", false);
        ret.put("reason", "telegram_not_found");
        call.resolve(ret);
    }

    @PluginMethod
    public void getAppLinkStatus(PluginCall call) {
        boolean enabled = true;
        boolean linkHandlingAllowed = true;
        int hostState = -1;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                DomainVerificationManager dvm =
                        getContext().getSystemService(DomainVerificationManager.class);
                if (dvm != null) {
                    DomainVerificationUserState userState =
                            dvm.getDomainVerificationUserState(getContext().getPackageName());
                    if (userState != null) {
                        linkHandlingAllowed = userState.isLinkHandlingAllowed();
                        Map<String, Integer> hostMap = userState.getHostToStateMap();
                        Integer st = hostMap != null ? hostMap.get("tetris.rahvalov.by") : null;
                        hostState = st != null ? st : DomainVerificationUserState.DOMAIN_STATE_NONE;
                        boolean hostApproved =
                                hostState == DomainVerificationUserState.DOMAIN_STATE_VERIFIED
                                        || hostState == DomainVerificationUserState.DOMAIN_STATE_SELECTED;
                        enabled = linkHandlingAllowed && hostApproved;
                    }
                }
            } catch (Exception ignored) {
                // Custom ROM without DomainVerificationManager
            }
        }

        JSObject ret = new JSObject();
        ret.put("enabled", enabled);
        ret.put("linkHandlingAllowed", linkHandlingAllowed);
        ret.put("hostState", hostState);
        call.resolve(ret);
    }

    @PluginMethod
    public void openAppLinkSettings(PluginCall call) {
        Context context = getContext();
        String pkg = context.getPackageName();
        boolean opened = false;
        String manufacturer = Build.MANUFACTURER != null ? Build.MANUFACTURER.toLowerCase() : "";
        boolean isXiaomi = manufacturer.contains("xiaomi")
                || manufacturer.contains("redmi")
                || manufacturer.contains("poco");

        // On Xiaomi MIUI/HyperOS, try AOSP's hidden AppLaunchSettings fragment first (exposes "+ Add link")
        if (isXiaomi && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                Intent aospIntent = new Intent();
                aospIntent.setClassName("com.android.settings", "com.android.settings.SubSettings");
                aospIntent.putExtra(
                        ":settings:show_fragment",
                        "com.android.settings.applications.intentpicker.AppLaunchSettings"
                );
                Bundle args = new Bundle();
                args.putString("package", pkg);
                args.putString("android.intent.extra.PACKAGE_NAME", pkg);
                aospIntent.putExtra(":settings:show_fragment_args", args);
                aospIntent.putExtra("package", pkg);
                aospIntent.setData(Uri.parse("package:" + pkg));
                aospIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(aospIntent);
                opened = true;
            } catch (Exception ignored) {
                // Fall back to standard ACTION_APP_OPEN_BY_DEFAULT_SETTINGS
            }
        }

        if (!opened && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                Intent intent = new Intent(
                        Settings.ACTION_APP_OPEN_BY_DEFAULT_SETTINGS,
                        Uri.parse("package:" + pkg)
                );
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
                opened = true;
            } catch (Exception ignored) {
                // Fall back to Application Details settings
            }
        }

        if (!opened) {
            try {
                Intent fallback = new Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + pkg)
                );
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(fallback);
                opened = true;
            } catch (Exception ignored) {
                // ignore
            }
        }

        JSObject ret = new JSObject();
        ret.put("opened", opened);
        call.resolve(ret);
    }

    @PluginMethod
    public void isIgnoringBatteryOptimizations(PluginCall call) {
        boolean ignoring = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                ignoring = pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
            }
        }
        JSObject ret = new JSObject();
        ret.put("ignoring", ignoring);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        Context context = getContext();
        String pkg = context.getPackageName();
        boolean ignoring = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                ignoring = pm.isIgnoringBatteryOptimizations(pkg);
            }
        }

        if (ignoring) {
            JSObject ret = new JSObject();
            ret.put("ignoring", true);
            ret.put("openedPrompt", false);
            call.resolve(ret);
            return;
        }

        boolean opened = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                intent.setData(Uri.parse("package:" + pkg));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
                opened = true;
            } catch (Exception ignored) {
                try {
                    Intent fallback = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                    fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(fallback);
                    opened = true;
                } catch (Exception ignored2) {
                    // ignore
                }
            }
        }

        JSObject ret = new JSObject();
        ret.put("ignoring", false);
        ret.put("openedPrompt", opened);
        call.resolve(ret);
    }

    @PluginMethod
    public void setSystemTheme(PluginCall call) {
        String bgColor = call.getString("bgColor", "#F2EEE4");
        boolean isLight = call.getBoolean("isLight", true);
        if (getActivity() instanceof MainActivity) {
            ((MainActivity) getActivity()).applySystemBarsTheme(bgColor, isLight);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void shareInvite(PluginCall call) {
        String title = call.getString("title", "Приглашение в Тетрис");
        String text = call.getString("text", "");
        if (text == null || text.trim().isEmpty()) {
            call.reject("Missing share text");
            return;
        }
        try {
            Intent sendIntent = new Intent(Intent.ACTION_SEND);
            sendIntent.setType("text/plain");
            sendIntent.putExtra(Intent.EXTRA_SUBJECT, title);
            sendIntent.putExtra(Intent.EXTRA_TEXT, text);

            Intent chooser = Intent.createChooser(sendIntent, title);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);

            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Не удалось открыть меню отправки: " + e.getMessage());
        }
    }

    @PluginMethod
    public void consumePendingDeepLink(PluginCall call) {
        String url = MainActivity.consumePendingDeepLink();
        JSObject ret = new JSObject();
        ret.put("url", url != null ? url : "");
        call.resolve(ret);
    }

    @PluginMethod
    public void cleanupTempApks(PluginCall call) {
        Context context = getContext();
        int deleted = 0;
        File dir = new File(context.getCacheDir(), UPDATES_DIR);
        if (dir.exists() && dir.isDirectory()) {
            File[] files = dir.listFiles();
            if (files != null) {
                for (File f : files) {
                    if (f.isFile() && f.delete()) {
                        deleted++;
                    }
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("deleted", deleted);
        call.resolve(ret);
    }

    @PluginMethod
    public void canInstallPackages(PluginCall call) {
        boolean allowed = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            allowed = getContext().getPackageManager().canRequestPackageInstalls();
        }
        JSObject ret = new JSObject();
        ret.put("allowed", allowed);
        call.resolve(ret);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        }
        call.resolve();
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String urlStr = call.getString("url");
        String fileName = call.getString("fileName", "tetris-update.apk");
        if (urlStr == null || urlStr.trim().isEmpty()) {
            call.reject("Missing APK url");
            return;
        }

        fileName = fileName.replaceAll("[^a-zA-Z0-9._-]", "_");
        if (!fileName.toLowerCase().endsWith(".apk")) {
            fileName += ".apk";
        }
        final String safeName = fileName;
        final Context context = getContext();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (!context.getPackageManager().canRequestPackageInstalls()) {
                Intent permIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                permIntent.setData(Uri.parse("package:" + context.getPackageName()));
                permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(permIntent);
                JSObject ret = new JSObject();
                ret.put("status", "needs_permission");
                call.resolve(ret);
                return;
            }
        }

        if (!isDownloading.compareAndSet(false, true)) {
            call.reject("Загрузка обновления уже выполняется");
            return;
        }

        new Thread(() -> {
            HttpURLConnection conn = null;
            File outFile = null;
            try {
                File dir = getUpdatesDir(context);
                File[] existing = dir.listFiles();
                if (existing != null) {
                    for (File f : existing) {
                        if (f.isFile()) f.delete();
                    }
                }

                String currentUrl = urlStr;
                int redirects = 0;
                while (redirects < 6) {
                    conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                    conn.setInstanceFollowRedirects(true);
                    conn.setUseCaches(false);
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setRequestProperty("User-Agent", "TetrisClassic-Android-Updater");
                    conn.setRequestProperty("Cache-Control", "no-cache, no-store, must-revalidate");
                    conn.setRequestProperty("Pragma", "no-cache");
                    int code = conn.getResponseCode();
                    if (code == HttpURLConnection.HTTP_MOVED_PERM
                            || code == HttpURLConnection.HTTP_MOVED_TEMP
                            || code == 307 || code == 308) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        if (loc == null) throw new Exception("Redirect without Location");
                        currentUrl = loc;
                        redirects++;
                        continue;
                    }
                    if (code < 200 || code >= 300) {
                        throw new Exception("HTTP " + code);
                    }
                    break;
                }

                int totalBytes = conn.getContentLength();
                outFile = new File(dir, safeName);

                try (InputStream in = new BufferedInputStream(conn.getInputStream());
                     FileOutputStream out = new FileOutputStream(outFile)) {
                    byte[] buffer = new byte[16384];
                    long received = 0;
                    int lastPercent = -1;
                    int count;
                    while ((count = in.read(buffer)) != -1) {
                        out.write(buffer, 0, count);
                        received += count;
                        if (totalBytes > 0) {
                            int percent = (int) Math.min(100, (received * 100L) / totalBytes);
                            if (percent != lastPercent) {
                                lastPercent = percent;
                                JSObject prog = new JSObject();
                                prog.put("percent", percent);
                                prog.put("received", received);
                                prog.put("total", totalBytes);
                                notifyListeners("downloadProgress", prog);
                            }
                        }
                    }
                    out.flush();
                }

                Uri apkUri = FileProvider.getUriForFile(
                        context,
                        context.getPackageName() + ".fileprovider",
                        outFile
                );
                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(installIntent);

                JSObject ret = new JSObject();
                ret.put("status", "installer_opened");
                call.resolve(ret);
            } catch (Exception e) {
                if (outFile != null && outFile.exists()) {
                    outFile.delete();
                }
                call.reject("Ошибка загрузки обновления: " + e.getMessage());
            } finally {
                isDownloading.set(false);
                if (conn != null) conn.disconnect();
            }
        }).start();
    }
}
