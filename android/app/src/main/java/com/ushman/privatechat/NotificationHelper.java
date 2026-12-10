package com.ushman.privatechat;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.app.RemoteInput;
import androidx.core.content.ContextCompat;
import java.util.List;
import org.json.JSONObject;

/**
 * Builds WhatsApp-style MessagingStyle notifications with inline RemoteInput reply
 * and high-priority Incoming Call notifications with Answer / Decline actions.
 */
public final class NotificationHelper {

    public static final int MESSAGE_NOTIF_ID = 4301;
    public static final int INCOMING_CALL_NOTIF_ID = 4302;

    public static final String CHANNEL_MESSAGES = "private_chat_messages_v1";
    public static final String CHANNEL_CALLS = "private_chat_incoming_call_v1";
    public static final String KEY_TEXT_REPLY = "key_text_reply";

    public static final String EXTRA_FROM_NOTIFICATION = "fromNotification";
    public static final String EXTRA_CALL_ACTION = "callAction";
    public static final String EXTRA_CALLER_ID = "callerId";
    public static final String EXTRA_CALL_KEY = "callKey";

    private NotificationHelper() {}

    public static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;

        if (manager.getNotificationChannel(CHANNEL_MESSAGES) == null) {
            NotificationChannel msgChannel = new NotificationChannel(
                CHANNEL_MESSAGES,
                "Messages",
                NotificationManager.IMPORTANCE_HIGH
            );
            msgChannel.setDescription("Incoming chat messages with quick reply");
            msgChannel.enableLights(true);
            msgChannel.setLightColor(Color.MAGENTA);
            msgChannel.enableVibration(true);
            msgChannel.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(msgChannel);
        }

        if (manager.getNotificationChannel(CHANNEL_CALLS) == null) {
            NotificationChannel callChannel = new NotificationChannel(
                CHANNEL_CALLS,
                "Incoming Calls",
                NotificationManager.IMPORTANCE_HIGH
            );
            callChannel.setDescription("Incoming voice and video call alerts");
            callChannel.enableLights(true);
            callChannel.setLightColor(Color.GREEN);
            // CallRingtoneHelper manages continuous ringtone + vibration and stops immediately on answer/decline
            callChannel.setSound(null, null);
            callChannel.enableVibration(false);
            callChannel.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(callChannel);
        }
    }

    private static boolean canPostNotifications(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                return false;
            }
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    private static int immutableFlags() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return flags;
    }

    private static int mutableReplyFlags() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            flags |= PendingIntent.FLAG_MUTABLE;
        }
        return flags;
    }

    public static void showOrUpdateMessageNotification(Context context, String partnerName) {
        if (!canPostNotifications(context)) return;
        ensureChannels(context);

        List<JSONObject> items = PushSessionStore.getNotifMessages(context);
        if (items.isEmpty()) return;

        String titleName = (partnerName != null && !partnerName.isEmpty())
            ? partnerName
            : PushSessionStore.getPartnerName(context);

        Person mePerson = new Person.Builder().setName("You").build();
        NotificationCompat.MessagingStyle style = new NotificationCompat.MessagingStyle(mePerson)
            .setConversationTitle(titleName);

        for (JSONObject item : items) {
            boolean isSelf = item.optBoolean("isSelf", false);
            String sender = item.optString("senderName", titleName);
            String text = item.optString("text", "");
            long ts = item.optLong("timestamp", System.currentTimeMillis());
            Person author = isSelf ? mePerson : new Person.Builder().setName(sender).build();
            style.addMessage(text, ts, author);
        }

        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        openIntent.putExtra(EXTRA_FROM_NOTIFICATION, true);
        PendingIntent contentPendingIntent = PendingIntent.getActivity(
            context,
            43010,
            openIntent,
            immutableFlags()
        );

        RemoteInput remoteInput = new RemoteInput.Builder(KEY_TEXT_REPLY)
            .setLabel("Reply to " + titleName)
            .build();

        Intent replyIntent = new Intent(context, NotificationReplyReceiver.class);
        replyIntent.setAction(NotificationReplyReceiver.ACTION_REPLY);
        PendingIntent replyPendingIntent = PendingIntent.getBroadcast(
            context,
            43011,
            replyIntent,
            mutableReplyFlags()
        );

        NotificationCompat.Action replyAction = new NotificationCompat.Action.Builder(
            android.R.drawable.ic_menu_send,
            "Reply",
            replyPendingIntent
        )
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(true)
            .build();

        JSONObject latest = items.get(items.size() - 1);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_MESSAGES)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setStyle(style)
            .setContentTitle(titleName)
            .setContentText(latest.optString("text", "New message"))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setOnlyAlertOnce(latest.optBoolean("isSelf", false))
            .setContentIntent(contentPendingIntent)
            .addAction(replyAction);

        NotificationManagerCompat.from(context).notify(MESSAGE_NOTIF_ID, builder.build());
    }

    public static void showIncomingCallNotification(
        Context context,
        String callerId,
        String callerName,
        String callType,
        String callKey
    ) {
        if (!canPostNotifications(context)) return;
        ensureChannels(context);

        boolean isVideo = "video".equalsIgnoreCase(callType);
        String displayCaller = (callerName != null && !callerName.isEmpty()) ? callerName : "Partner";
        String callDesc = isVideo ? "Incoming video call" : "Incoming voice call";

        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        openIntent.putExtra(EXTRA_FROM_NOTIFICATION, true);
        PendingIntent fullScreenPendingIntent = PendingIntent.getActivity(
            context,
            43020,
            openIntent,
            immutableFlags()
        );

        Intent answerIntent = new Intent(context, MainActivity.class);
        answerIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        answerIntent.putExtra(EXTRA_FROM_NOTIFICATION, true);
        answerIntent.putExtra(EXTRA_CALL_ACTION, "answer");
        answerIntent.putExtra(EXTRA_CALLER_ID, callerId != null ? callerId : "");
        answerIntent.putExtra(EXTRA_CALL_KEY, callKey != null ? callKey : "");
        PendingIntent answerPendingIntent = PendingIntent.getActivity(
            context,
            43021,
            answerIntent,
            immutableFlags()
        );

        Intent declineIntent = new Intent(context, CallActionReceiver.class);
        declineIntent.setAction(CallActionReceiver.ACTION_DECLINE);
        declineIntent.putExtra(EXTRA_CALLER_ID, callerId != null ? callerId : "");
        declineIntent.putExtra(EXTRA_CALL_KEY, callKey != null ? callKey : "");
        PendingIntent declinePendingIntent = PendingIntent.getBroadcast(
            context,
            43022,
            declineIntent,
            immutableFlags()
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_CALLS)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(displayCaller)
            .setContentText(callDesc)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setTimeoutAfter(45000L)
            .setContentIntent(fullScreenPendingIntent)
            .setFullScreenIntent(fullScreenPendingIntent, true)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Decline", declinePendingIntent)
            .addAction(android.R.drawable.ic_menu_call, "Answer", answerPendingIntent);

        NotificationManagerCompat.from(context).notify(INCOMING_CALL_NOTIF_ID, builder.build());
    }

    public static void cancelIncomingCallNotification(Context context) {
        NotificationManagerCompat.from(context).cancel(INCOMING_CALL_NOTIF_ID);
    }

    public static void cancelMessageNotifications(Context context) {
        PushSessionStore.clearNotifMessages(context);
        NotificationManagerCompat.from(context).cancel(MESSAGE_NOTIF_ID);
    }
}
