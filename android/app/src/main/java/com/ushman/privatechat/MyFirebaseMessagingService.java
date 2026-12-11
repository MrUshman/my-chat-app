package com.ushman.privatechat;

import android.content.Context;
import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Wakes the Android app via high-priority FCM even when swiped closed from Recents
 * or sleeping in Doze mode, rendering WhatsApp-style message & incoming call alerts.
 */
public class MyFirebaseMessagingService extends FirebaseMessagingService {

    private static final ExecutorService tokenSyncExecutor = Executors.newSingleThreadExecutor();

    @Override
    public void onNewToken(@NonNull String token) {
        super.onNewToken(token);
        Context appCtx = getApplicationContext();
        PushSessionStore.saveFcmToken(appCtx, token);

        String authToken = PushSessionStore.getAuthToken(appCtx);
        if (authToken != null && !authToken.isEmpty()) {
            tokenSyncExecutor.execute(() -> {
                try {
                    JSONObject body = new JSONObject();
                    body.put("token", token);
                    PushSessionStore.postJsonAuthenticated(appCtx, "/api/auth/fcm-token", body);
                } catch (Exception ignored) {}
            });
        }
    }

    @Override
    public void onMessageReceived(@NonNull RemoteMessage remoteMessage) {
        super.onMessageReceived(remoteMessage);
        Map<String, String> data = remoteMessage.getData();
        if (data == null || data.isEmpty()) return;

        Context appCtx = getApplicationContext();
        String type = data.get("type");
        if (type == null) return;

        if ("message".equals(type)) {
            if (MainActivity.isAppInForeground()) {
                return;
            }
            String senderName = data.get("senderName");
            String rawBody = data.get("body");
            String body = PushSessionStore.decryptE2EEText(appCtx, rawBody);
            long timestamp = System.currentTimeMillis();
            try {
                String rawTs = data.get("timestamp");
                if (rawTs != null && !rawTs.isEmpty()) {
                    timestamp = Long.parseLong(rawTs);
                }
            } catch (NumberFormatException ignored) {}

            PushSessionStore.appendNotifMessage(appCtx, senderName, body, timestamp, false);
            NotificationHelper.showOrUpdateMessageNotification(appCtx, senderName);
            return;
        }

        if ("call".equals(type)) {
            if (MainActivity.isAppInForeground()) {
                return;
            }
            String callerId = data.get("callerId");
            String callerName = data.get("callerName");
            String callType = data.get("callType");
            String callKey = data.get("callKey");

            CallRingtoneHelper.start(appCtx);
            NotificationHelper.showIncomingCallNotification(appCtx, callerId, callerName, callType, callKey);
            return;
        }

        if ("call_ended".equals(type)) {
            CallRingtoneHelper.stop();
            NotificationHelper.cancelIncomingCallNotification(appCtx);
        }
    }
}
