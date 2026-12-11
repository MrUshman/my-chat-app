package com.ushman.privatechat;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Hardware-backed AndroidKeyStore + SharedPreferences & HTTPS REST helper
 * for closed-app E2EE push decryption, encrypted inline notification replies,
 * and call decline actions.
 */
public final class PushSessionStore {

    private static final String PREFS_NAME = "PrivateChatPushPrefs";
    private static final String KEYSTORE_ALIAS = "PrivateChatPrefsAesKeyV1";
    private static final String KS_PREFIX = "ks1:";
    private static final String E2EE_PREFIX = "e2ee:v1:";

    private static final String KEY_AUTH_TOKEN = "auth_token";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_SELF_NAME = "self_name";
    private static final String KEY_FCM_TOKEN = "fcm_token";
    private static final String KEY_SHARED_AES = "shared_e2ee_aes";
    private static final String KEY_MESSAGES_JSON = "notif_messages_json";
    private static final String KEY_PARTNER_NAME = "notif_partner_name";
    private static final String KEY_PENDING_ACTION = "pending_call_action";
    private static final String KEY_PENDING_CALLER_ID = "pending_call_caller_id";
    private static final String KEY_PENDING_CALL_KEY = "pending_call_key";
    private static final String KEY_PENDING_TS = "pending_call_ts";
    private static final String KEY_FROM_NOTIF = "open_from_notif";

    private static final int MAX_STACKED_MESSAGES = 8;
    private static final long PENDING_CALL_TTL_MS = 45000L;
    private static final SecureRandom secureRandom = new SecureRandom();

    private PushSessionStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static SecretKey getOrCreateKeyStoreKey() throws Exception {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return null;
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(KEYSTORE_ALIAS)) {
            KeyStore.Entry entry = ks.getEntry(KEYSTORE_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        kg.init(
            new KeyGenParameterSpec.Builder(
                KEYSTORE_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        );
        return kg.generateKey();
    }

    private static String protectSecret(String plaintext) {
        if (plaintext == null || plaintext.isEmpty()) return "";
        try {
            SecretKey ksKey = getOrCreateKeyStoreKey();
            if (ksKey == null) return plaintext;
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, ksKey);
            byte[] iv = cipher.getIV();
            byte[] ct = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            return KS_PREFIX
                + Base64.encodeToString(iv, Base64.NO_WRAP)
                + ":"
                + Base64.encodeToString(ct, Base64.NO_WRAP);
        } catch (Exception e) {
            return plaintext;
        }
    }

    private static String unprotectSecret(String stored) {
        if (stored == null || stored.isEmpty()) return "";
        if (!stored.startsWith(KS_PREFIX)) return stored;
        try {
            SecretKey ksKey = getOrCreateKeyStoreKey();
            if (ksKey == null) return "";
            String rest = stored.substring(KS_PREFIX.length());
            int sep = rest.indexOf(':');
            if (sep <= 0) return "";
            byte[] iv = Base64.decode(rest.substring(0, sep), Base64.DEFAULT);
            byte[] ct = Base64.decode(rest.substring(sep + 1), Base64.DEFAULT);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, ksKey, new GCMParameterSpec(128, iv));
            byte[] plain = cipher.doFinal(ct);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    public static void saveSession(Context context, String authToken, String serverUrl, String selfName) {
        SharedPreferences.Editor editor = prefs(context).edit();
        if (authToken != null && !authToken.isEmpty()) {
            editor.putString(KEY_AUTH_TOKEN, protectSecret(authToken));
        }
        if (serverUrl != null && !serverUrl.isEmpty()) {
            editor.putString(KEY_SERVER_URL, serverUrl);
        }
        if (selfName != null && !selfName.isEmpty()) {
            editor.putString(KEY_SELF_NAME, selfName);
        }
        editor.apply();
    }

    public static void saveSharedE2EEKey(Context context, String sharedKeyBase64) {
        SharedPreferences.Editor editor = prefs(context).edit();
        if (sharedKeyBase64 != null && !sharedKeyBase64.isEmpty()) {
            editor.putString(KEY_SHARED_AES, protectSecret(sharedKeyBase64));
        }
        editor.apply();
    }

    public static String getSharedE2EEKey(Context context) {
        return unprotectSecret(prefs(context).getString(KEY_SHARED_AES, ""));
    }

    public static void clearSession(Context context) {
        prefs(context).edit()
            .remove(KEY_AUTH_TOKEN)
            .remove(KEY_SHARED_AES)
            .remove(KEY_SELF_NAME)
            .remove(KEY_MESSAGES_JSON)
            .remove(KEY_PARTNER_NAME)
            .remove(KEY_PENDING_ACTION)
            .remove(KEY_PENDING_CALLER_ID)
            .remove(KEY_PENDING_CALL_KEY)
            .remove(KEY_PENDING_TS)
            .remove(KEY_FROM_NOTIF)
            .apply();
    }

    public static String getAuthToken(Context context) {
        return unprotectSecret(prefs(context).getString(KEY_AUTH_TOKEN, ""));
    }

    public static String getServerUrl(Context context) {
        String url = prefs(context).getString(KEY_SERVER_URL, "https://my-chat-app-87ys.onrender.com");
        if (url == null || url.isEmpty()) {
            return "https://my-chat-app-87ys.onrender.com";
        }
        return url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
    }

    public static String encryptE2EEText(Context context, String plainText) {
        if (plainText == null || plainText.isEmpty()) return plainText;
        String keyB64 = getSharedE2EEKey(context);
        if (keyB64 == null || keyB64.isEmpty()) return plainText;

        try {
            byte[] keyBytes = Base64.decode(keyB64, Base64.DEFAULT);
            if (keyBytes.length != 32) return plainText;
            byte[] iv = new byte[12];
            secureRandom.nextBytes(iv);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(keyBytes, "AES"), new GCMParameterSpec(128, iv));
            byte[] ct = cipher.doFinal(plainText.getBytes(StandardCharsets.UTF_8));
            return E2EE_PREFIX
                + Base64.encodeToString(iv, Base64.NO_WRAP)
                + ":"
                + Base64.encodeToString(ct, Base64.NO_WRAP);
        } catch (Exception e) {
            return plainText;
        }
    }

    public static String decryptE2EEText(Context context, String value) {
        if (value == null || !value.startsWith(E2EE_PREFIX)) return value;
        String keyB64 = getSharedE2EEKey(context);
        if (keyB64 == null || keyB64.isEmpty()) {
            return "🔒 Encrypted message (Open app to unlock)";
        }

        try {
            byte[] keyBytes = Base64.decode(keyB64, Base64.DEFAULT);
            if (keyBytes.length != 32) {
                return "🔒 Encrypted message (Open app to unlock)";
            }
            String rest = value.substring(E2EE_PREFIX.length());
            int sep = rest.indexOf(':');
            if (sep <= 0) return "🔒 Encrypted message";
            byte[] iv = Base64.decode(rest.substring(0, sep), Base64.DEFAULT);
            byte[] ct = Base64.decode(rest.substring(sep + 1), Base64.DEFAULT);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(keyBytes, "AES"), new GCMParameterSpec(128, iv));
            byte[] plain = cipher.doFinal(ct);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "🔒 Encrypted message (Open app to unlock)";
        }
    }

    public static void saveFcmToken(Context context, String token) {
        if (token == null || token.isEmpty()) return;
        prefs(context).edit().putString(KEY_FCM_TOKEN, token).apply();
    }

    public static String getFcmToken(Context context) {
        return prefs(context).getString(KEY_FCM_TOKEN, "");
    }

    public static synchronized void appendNotifMessage(
        Context context,
        String senderName,
        String text,
        long timestamp,
        boolean isSelf
    ) {
        try {
            JSONArray arr = new JSONArray(prefs(context).getString(KEY_MESSAGES_JSON, "[]"));
            JSONObject item = new JSONObject();
            item.put("senderName", senderName != null && !senderName.isEmpty() ? senderName : "Partner");
            item.put("text", text != null ? text : "");
            item.put("timestamp", timestamp > 0 ? timestamp : System.currentTimeMillis());
            item.put("isSelf", isSelf);
            arr.put(item);

            JSONArray trimmed = new JSONArray();
            int start = Math.max(0, arr.length() - MAX_STACKED_MESSAGES);
            for (int i = start; i < arr.length(); i++) {
                trimmed.put(arr.get(i));
            }

            SharedPreferences.Editor ed = prefs(context).edit();
            ed.putString(KEY_MESSAGES_JSON, trimmed.toString());
            if (!isSelf && senderName != null && !senderName.isEmpty()) {
                ed.putString(KEY_PARTNER_NAME, senderName);
            }
            ed.apply();
        } catch (Exception ignored) {}
    }

    public static synchronized List<JSONObject> getNotifMessages(Context context) {
        List<JSONObject> out = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(prefs(context).getString(KEY_MESSAGES_JSON, "[]"));
            for (int i = 0; i < arr.length(); i++) {
                out.add(arr.getJSONObject(i));
            }
        } catch (Exception ignored) {}
        return out;
    }

    public static String getPartnerName(Context context) {
        return prefs(context).getString(KEY_PARTNER_NAME, "Partner");
    }

    public static synchronized void clearNotifMessages(Context context) {
        prefs(context).edit().remove(KEY_MESSAGES_JSON).apply();
    }

    public static void setPendingCallAction(
        Context context,
        String action,
        String callerId,
        String callKey
    ) {
        prefs(context).edit()
            .putString(KEY_PENDING_ACTION, action != null ? action : "")
            .putString(KEY_PENDING_CALLER_ID, callerId != null ? callerId : "")
            .putString(KEY_PENDING_CALL_KEY, callKey != null ? callKey : "")
            .putLong(KEY_PENDING_TS, System.currentTimeMillis())
            .apply();
    }

    public static void setOpenedFromNotification(Context context, boolean fromNotif) {
        prefs(context).edit().putBoolean(KEY_FROM_NOTIF, fromNotif).apply();
    }

    public static JSONObject consumeLaunchState(Context context) {
        JSONObject result = new JSONObject();
        SharedPreferences p = prefs(context);
        boolean fromNotif = p.getBoolean(KEY_FROM_NOTIF, false);
        String action = p.getString(KEY_PENDING_ACTION, "");
        String callerId = p.getString(KEY_PENDING_CALLER_ID, "");
        String callKey = p.getString(KEY_PENDING_CALL_KEY, "");
        long ts = p.getLong(KEY_PENDING_TS, 0L);

        boolean freshCallAction = !action.isEmpty() && (System.currentTimeMillis() - ts) < PENDING_CALL_TTL_MS;

        try {
            result.put("openFromNotification", fromNotif || freshCallAction);
            result.put("pendingCallAction", freshCallAction ? action : "");
            result.put("callerId", freshCallAction ? callerId : "");
            result.put("callKey", freshCallAction ? callKey : "");
        } catch (Exception ignored) {}

        p.edit()
            .remove(KEY_FROM_NOTIF)
            .remove(KEY_PENDING_ACTION)
            .remove(KEY_PENDING_CALLER_ID)
            .remove(KEY_PENDING_CALL_KEY)
            .remove(KEY_PENDING_TS)
            .apply();

        return result;
    }

    public static boolean postJsonAuthenticated(Context context, String path, JSONObject body) {
        String authToken = getAuthToken(context);
        if (authToken == null || authToken.isEmpty()) {
            return false;
        }

        HttpURLConnection conn = null;
        try {
            URL url = new URL(getServerUrl(context) + path);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(12000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            conn.setRequestProperty("Authorization", "Bearer " + authToken);

            byte[] payload = (body != null ? body.toString() : "{}").getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload);
            }

            int status = conn.getResponseCode();
            if (status >= 200 && status < 300) {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()))) {
                    while (br.readLine() != null) {}
                }
                return true;
            }
            return false;
        } catch (Exception e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
