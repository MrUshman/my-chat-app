package com.ushman.privatechat;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "CallKeepAlive")
public class CallKeepAlivePlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        try {
            Context context = getContext();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                        != PackageManager.PERMISSION_GRANTED) {
                    JSObject res = new JSObject();
                    res.put("started", false);
                    res.put("reason", "RECORD_AUDIO permission not granted");
                    call.resolve(res);
                    return;
                }
            }

            String partnerName = call.getString("partnerName", "Partner");
            String callType = call.getString("callType", "audio");

            Intent intent = new Intent(context, CallForegroundService.class);
            intent.setAction(CallForegroundService.ACTION_START);
            intent.putExtra(CallForegroundService.EXTRA_PARTNER_NAME, partnerName);
            intent.putExtra(CallForegroundService.EXTRA_CALL_TYPE, callType);

            ContextCompat.startForegroundService(context, intent);

            JSObject res = new JSObject();
            res.put("started", true);
            call.resolve(res);
        } catch (Exception e) {
            JSObject res = new JSObject();
            res.put("started", false);
            res.put("error", e.getMessage());
            call.resolve(res);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        try {
            Context context = getContext();
            Intent intent = new Intent(context, CallForegroundService.class);
            context.stopService(intent);
        } catch (Exception ignored) {}

        JSObject res = new JSObject();
        res.put("stopped", true);
        call.resolve(res);
    }

    @PluginMethod
    public void requestBatteryOptimizationExemption(PluginCall call) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Context context = getContext();
                PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
                String pkg = context.getPackageName();
                if (pm != null && !pm.isIgnoringBatteryOptimizations(pkg)) {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    intent.setData(Uri.parse("package:" + pkg));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(intent);
                }
            }
        } catch (Exception ignored) {}
        call.resolve();
    }
}
