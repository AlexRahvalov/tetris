package com.alexrahvalov.tetris;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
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

@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {
    private static final String UPDATES_DIR = "updates";

    private File getUpdatesDir(Context context) {
        File dir = new File(context.getCacheDir(), UPDATES_DIR);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        return dir;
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
    public void openTelegramLink(PluginCall call) {
        String tgUrl = call.getString("tgUrl");
        String httpsUrl = call.getString("httpsUrl");
        Context context = getContext();

        // 1. Try native tg:// intent directly (bypasses Android 11+ resolveActivity issues)
        if (tgUrl != null && !tgUrl.trim().isEmpty()) {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(tgUrl));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("method", "tg_app");
                call.resolve(ret);
                return;
            } catch (Exception ignored) {
                // Try explicit Telegram package names
            }

            String[] tgPackages = new String[] {
                "org.telegram.messenger",
                "org.telegram.messenger.web",
                "org.thunderdog.challegram",
                "nekox.messenger",
                "xyz.nextalone.nagram"
            };
            for (String pkg : tgPackages) {
                try {
                    Intent pkgIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(tgUrl));
                    pkgIntent.setPackage(pkg);
                    pkgIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(pkgIntent);
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("method", "tg_pkg:" + pkg);
                    call.resolve(ret);
                    return;
                } catch (Exception ignored) {
                    // try next package
                }
            }
        }

        // 2. Fallback to external browser with https://t.me/...
        if (httpsUrl != null && !httpsUrl.trim().isEmpty()) {
            try {
                Intent webIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(httpsUrl));
                webIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(webIntent);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("method", "external_browser");
                call.resolve(ret);
                return;
            } catch (Exception e) {
                call.reject("Не удалось открыть Telegram: " + e.getMessage());
                return;
            }
        }

        call.reject("Пустая ссылка Telegram");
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

        // Sanitize file name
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

        new Thread(() -> {
            HttpURLConnection conn = null;
            File outFile = null;
            try {
                // Clean old temp APKs before downloading a new one
                File dir = getUpdatesDir(context);
                File[] existing = dir.listFiles();
                if (existing != null) {
                    for (File f : existing) {
                        if (f.isFile()) f.delete();
                    }
                }

                // Follow redirects manually (GitHub Releases -> S3/CDN)
                String currentUrl = urlStr;
                int redirects = 0;
                while (redirects < 6) {
                    conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                    conn.setInstanceFollowRedirects(true);
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setRequestProperty("User-Agent", "TetrisOnline-Android-Updater");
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

                // Launch native Android package installer via FileProvider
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
                if (conn != null) conn.disconnect();
            }
        }).start();
    }
}
