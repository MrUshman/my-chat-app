package com.ushman.privatechat;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {

    private static final int RUNTIME_PERMISSIONS_REQUEST_CODE = 1001;
    private static volatile boolean appInForeground = false;
    private long lastBackPressTime = 0L;

    public static boolean isAppInForeground() {
        return appInForeground;
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CallKeepAlivePlugin.class);
        registerPlugin(PushBridgePlugin.class);
        super.onCreate(savedInstanceState);
        handleNotificationIntent(getIntent());

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                handleAppBackPress();
            }
        });

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView webView = this.bridge.getWebView();
            WebSettings settings = webView.getSettings();
            settings.setMediaPlaybackRequiresUserGesture(false);

            // Harden WebView against local file reads, location leaks, and unsafe URLs
            settings.setAllowFileAccess(false);
            settings.setAllowFileAccessFromFileURLs(false);
            settings.setAllowUniversalAccessFromFileURLs(false);
            settings.setGeolocationEnabled(false);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                settings.setSafeBrowsingEnabled(true);
            }

            CookieManager cookieManager = CookieManager.getInstance();
            cookieManager.setAcceptCookie(true);
            cookieManager.setAcceptThirdPartyCookies(webView, true);

            webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
                try {
                    if (url != null && (url.startsWith("https://") || url.startsWith("http://"))) {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                    }
                } catch (Exception ignored) {}
            });
        }

        requestAppPermissionsIfNeeded();
    }

    @Override
    public void onResume() {
        super.onResume();
        appInForeground = true;
        CallRingtoneHelper.stop();
        NotificationHelper.cancelIncomingCallNotification(this);
        NotificationHelper.cancelMessageNotifications(this);
    }

    @Override
    public void onPause() {
        appInForeground = false;
        super.onPause();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleNotificationIntent(intent);
    }

    private void handleNotificationIntent(Intent intent) {
        if (intent == null) return;
        boolean fromNotif = intent.getBooleanExtra(NotificationHelper.EXTRA_FROM_NOTIFICATION, false);
        String callAction = intent.getStringExtra(NotificationHelper.EXTRA_CALL_ACTION);
        String callerId = intent.getStringExtra(NotificationHelper.EXTRA_CALLER_ID);
        String callKey = intent.getStringExtra(NotificationHelper.EXTRA_CALL_KEY);

        if (fromNotif) {
            PushSessionStore.setOpenedFromNotification(this, true);
            NotificationHelper.cancelMessageNotifications(this);
        }

        if ("answer".equals(callAction)) {
            CallRingtoneHelper.stop();
            NotificationHelper.cancelIncomingCallNotification(this);
            PushSessionStore.setPendingCallAction(this, "answer", callerId, callKey);
        }

        if ((fromNotif || "answer".equals(callAction)) && this.bridge != null && this.bridge.getWebView() != null) {
            String js = "if (typeof window.__onNativeNotificationLaunch === 'function') { window.__onNativeNotificationLaunch(); }";
            this.bridge.getWebView().post(() -> this.bridge.getWebView().evaluateJavascript(js, null));
        }
    }

    private void handleAppBackPress() {
        if (this.bridge == null || this.bridge.getWebView() == null) {
            exitWithDoubleBackCheck();
            return;
        }

        WebView webView = this.bridge.getWebView();
        String js = "(function(){try{if(typeof window.__handleAndroidBackPress==='function'){return String(window.__handleAndroidBackPress());}}catch(e){}return 'NO_HANDLER';})();";
        webView.evaluateJavascript(js, value -> {
            if ("\"HANDLED\"".equals(value)) {
                return;
            }
            if ("\"EXIT\"".equals(value)) {
                moveTaskToBack(true);
                return;
            }
            if (webView.canGoBack()) {
                webView.goBack();
            } else {
                exitWithDoubleBackCheck();
            }
        });
    }

    private void exitWithDoubleBackCheck() {
        long now = System.currentTimeMillis();
        if (now - lastBackPressTime < 2000L) {
            lastBackPressTime = 0L;
            moveTaskToBack(true);
        } else {
            lastBackPressTime = now;
            Toast.makeText(this, "Press back again to exit", Toast.LENGTH_SHORT).show();
        }
    }

    private void requestAppPermissionsIfNeeded() {
        List<String> needed = new ArrayList<>();
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO);
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.CAMERA);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.POST_NOTIFICATIONS);
            }
        }
        if (!needed.isEmpty()) {
            ActivityCompat.requestPermissions(
                this,
                needed.toArray(new String[0]),
                RUNTIME_PERMISSIONS_REQUEST_CODE
            );
        }
    }
}
