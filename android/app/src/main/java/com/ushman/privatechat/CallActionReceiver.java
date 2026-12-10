package com.ushman.privatechat;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Handles background "Decline" action directly from the incoming-call notification.
 */
public class CallActionReceiver extends BroadcastReceiver {

    public static final String ACTION_DECLINE = "com.ushman.privatechat.action.DECLINE_CALL";
    private static final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_DECLINE.equals(intent.getAction())) return;

        final Context appCtx = context.getApplicationContext();
        CallRingtoneHelper.stop();
        NotificationHelper.cancelIncomingCallNotification(appCtx);

        final String callerId = intent.getStringExtra(NotificationHelper.EXTRA_CALLER_ID);
        final String callKey = intent.getStringExtra(NotificationHelper.EXTRA_CALL_KEY);
        final PendingResult pendingResult = goAsync();

        executor.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("action", "decline");
                if (callerId != null) body.put("callerId", callerId);
                if (callKey != null) body.put("callKey", callKey);
                PushSessionStore.postJsonAuthenticated(appCtx, "/api/messages/call-action", body);
            } catch (Exception ignored) {
            } finally {
                pendingResult.finish();
            }
        });
    }
}
