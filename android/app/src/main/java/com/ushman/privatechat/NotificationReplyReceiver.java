package com.ushman.privatechat;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import androidx.core.app.RemoteInput;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Handles inline "Reply" submissions directly from the Android notification shade
 * while the app is closed or backgrounded.
 */
public class NotificationReplyReceiver extends BroadcastReceiver {

    public static final String ACTION_REPLY = "com.ushman.privatechat.action.INLINE_REPLY";
    private static final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_REPLY.equals(intent.getAction())) return;

        Bundle remoteInput = RemoteInput.getResultsFromIntent(intent);
        if (remoteInput == null) return;

        CharSequence rawReply = remoteInput.getCharSequence(NotificationHelper.KEY_TEXT_REPLY);
        String replyText = rawReply != null ? rawReply.toString().trim() : "";
        if (replyText.isEmpty()) return;

        final PendingResult pendingResult = goAsync();
        final Context appCtx = context.getApplicationContext();

        executor.execute(() -> {
            try {
                String wireText = PushSessionStore.encryptE2EEText(appCtx, replyText);
                JSONObject body = new JSONObject();
                body.put("text", wireText);
                body.put("clientMessageId", "push-reply-" + System.currentTimeMillis());

                boolean sent = PushSessionStore.postJsonAuthenticated(appCtx, "/api/messages", body);
                String partnerName = PushSessionStore.getPartnerName(appCtx);

                if (sent) {
                    PushSessionStore.appendNotifMessage(
                        appCtx,
                        "You",
                        replyText,
                        System.currentTimeMillis(),
                        true
                    );
                } else {
                    PushSessionStore.appendNotifMessage(
                        appCtx,
                        "You",
                        "Failed to send — tap to open app",
                        System.currentTimeMillis(),
                        true
                    );
                }
                NotificationHelper.showOrUpdateMessageNotification(appCtx, partnerName);
            } catch (Exception ignored) {
            } finally {
                pendingResult.finish();
            }
        });
    }
}
