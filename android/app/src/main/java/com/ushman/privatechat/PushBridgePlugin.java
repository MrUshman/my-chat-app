package com.ushman.privatechat;

import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import org.json.JSONObject;

/**
 * Bridges WebView authentication state and FCM registration/launch actions
 * for the native Android APK only (never affects browser/website users).
 */
@CapacitorPlugin(name = "PushBridge")
public class PushBridgePlugin extends Plugin {

    @PluginMethod
    public void syncSession(PluginCall call) {
        Context context = getContext();
        String token = call.getString("token", "");
        String serverUrl = call.getString("serverUrl", "https://my-chat-app-87ys.onrender.com");
        String selfName = call.getString("selfName", "");
        String sharedKeyBase64 = call.getString("sharedKeyBase64", "");

        PushSessionStore.saveSession(context, token, serverUrl, selfName);
        if (sharedKeyBase64 != null && !sharedKeyBase64.isEmpty()) {
            PushSessionStore.saveSharedE2EEKey(context, sharedKeyBase64);
        }
        NotificationHelper.ensureChannels(context);

        boolean firebaseConfigured = false;
        try {
            if (FirebaseApp.getApps(context).isEmpty()) {
                FirebaseApp.initializeApp(context);
            }
            firebaseConfigured = !FirebaseApp.getApps(context).isEmpty();
        } catch (Exception ignored) {
            firebaseConfigured = false;
        }

        if (!firebaseConfigured) {
            JSObject res = new JSObject();
            res.put("firebaseConfigured", false);
            res.put("fcmToken", PushSessionStore.getFcmToken(context));
            call.resolve(res);
            return;
        }

        try {
            FirebaseMessaging.getInstance().getToken()
                .addOnSuccessListener(fcmToken -> {
                    PushSessionStore.saveFcmToken(context, fcmToken);
                    JSObject res = new JSObject();
                    res.put("firebaseConfigured", true);
                    res.put("fcmToken", fcmToken != null ? fcmToken : "");
                    call.resolve(res);
                })
                .addOnFailureListener(err -> {
                    JSObject res = new JSObject();
                    res.put("firebaseConfigured", true);
                    res.put("fcmToken", PushSessionStore.getFcmToken(context));
                    res.put("error", err.getMessage());
                    call.resolve(res);
                });
        } catch (Exception e) {
            JSObject res = new JSObject();
            res.put("firebaseConfigured", false);
            res.put("fcmToken", PushSessionStore.getFcmToken(context));
            res.put("error", e.getMessage());
            call.resolve(res);
        }
    }

    @PluginMethod
    public void clearSession(PluginCall call) {
        Context context = getContext();
        String oldFcmToken = PushSessionStore.getFcmToken(context);
        CallRingtoneHelper.stop();
        NotificationHelper.cancelIncomingCallNotification(context);
        NotificationHelper.cancelMessageNotifications(context);
        PushSessionStore.clearSession(context);

        JSObject res = new JSObject();
        res.put("cleared", true);
        res.put("fcmToken", oldFcmToken != null ? oldFcmToken : "");
        call.resolve(res);
    }

    @PluginMethod
    public void clearMessageNotifications(PluginCall call) {
        NotificationHelper.cancelMessageNotifications(getContext());
        JSObject res = new JSObject();
        res.put("cleared", true);
        call.resolve(res);
    }

    @PluginMethod
    public void consumeLaunchState(PluginCall call) {
        JSONObject state = PushSessionStore.consumeLaunchState(getContext());
        JSObject res = new JSObject();
        res.put("openFromNotification", state.optBoolean("openFromNotification", false));
        res.put("pendingCallAction", state.optString("pendingCallAction", ""));
        res.put("callerId", state.optString("callerId", ""));
        res.put("callKey", state.optString("callKey", ""));
        call.resolve(res);
    }
}
