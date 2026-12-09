package com.viluong.ai.business;

import com.viluong.superbusiness.R;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.KeyguardManager;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.BitmapDrawable;
import android.graphics.drawable.Drawable;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.ContactsContract;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.telephony.SmsManager;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@CapacitorPlugin(
    name = "ViLuongBridge",
    permissions = {
        @Permission(
            alias = "location",
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION
            }
        ),
        @Permission(
            alias = "microphone",
            strings = {
                Manifest.permission.RECORD_AUDIO
            }
        ),
        @Permission(
            alias = "postNotifications",
            strings = {
                "android.permission.POST_NOTIFICATIONS"
            }
        ),
        @Permission(
            alias = "contactsSms",
            strings = {
                Manifest.permission.READ_CONTACTS,
                Manifest.permission.CALL_PHONE,
                Manifest.permission.SEND_SMS
            }
        )
    }
)
public class ViLuongBridgePlugin extends Plugin {
    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static ViLuongBridgePlugin activeInstance;
    private static volatile boolean appInForeground = false;
    private static volatile Boolean pendingLockScreenWake = null;
    private static volatile boolean pendingLockScreenWakeDetected = false;
    private static volatile String pendingLockScreenRemainder = null;
    private SpeechRecognizer speechRecognizer;
    private boolean isSpeechActive = false;

    public static void setAppInForeground(boolean foreground) {
        appInForeground = foreground;
    }

    public static boolean isAppInForeground() {
        return appInForeground && activeInstance != null;
    }

    @Override
    public void load() {
        super.load();
        activeInstance = this;
        if (pendingLockScreenWake != null) {
            boolean locked = pendingLockScreenWake;
            boolean wakeDetected = pendingLockScreenWakeDetected;
            String rem = pendingLockScreenRemainder;
            pendingLockScreenWake = null;
            pendingLockScreenWakeDetected = false;
            pendingLockScreenRemainder = null;
            emitLockScreenWakeEvent(locked, wakeDetected, rem);
        }
    }

    public static void emitNotificationEvent(String pkg, String appName, String sender, String message) {
        emitNotificationEvent("", 0, System.currentTimeMillis(), pkg, appName, sender, message, "", false);
    }

    public static void emitNotificationEvent(
        String uniqueKey,
        int notifId,
        long postTime,
        String pkg,
        String appName,
        String sender,
        String message,
        String logLine,
        boolean spokenByNative
    ) {
        if (activeInstance != null) {
            JSObject data = new JSObject();
            data.put("uniqueKey", uniqueKey);
            data.put("notifId", notifId);
            data.put("postTime", postTime);
            data.put("packageName", pkg);
            data.put("appName", appName);
            data.put("sender", sender);
            data.put("message", message);
            data.put("logLine", logLine);
            data.put("spokenByNative", spokenByNative);
            activeInstance.notifyListeners("nativeNotification", data, true);
        }
    }

    public static void emitLockScreenWakeEvent(boolean isLocked) {
        emitLockScreenWakeEvent(isLocked, false, null);
    }

    public static void emitLockScreenWakeEvent(boolean isLocked, boolean wakeWordDetected, String remainder) {
        if (activeInstance != null) {
            pendingLockScreenWake = null;
            pendingLockScreenWakeDetected = false;
            pendingLockScreenRemainder = null;
            JSObject data = new JSObject();
            data.put("isLocked", isLocked);
            data.put("locked", isLocked);
            data.put("wakeWordDetected", wakeWordDetected);
            data.put("remainder", remainder != null ? remainder : "");
            activeInstance.notifyListeners("lockScreenWake", data, isLocked || wakeWordDetected);
        } else {
            pendingLockScreenWake = (isLocked || wakeWordDetected) ? isLocked : null;
            pendingLockScreenWakeDetected = wakeWordDetected;
            pendingLockScreenRemainder = remainder;
        }
    }

    public static void emitAmbientDbLevel(double db, boolean isLocked) {
        if (activeInstance != null) {
            JSObject data = new JSObject();
            data.put("db", db);
            data.put("isLocked", isLocked);
            activeInstance.notifyListeners("ambientNoiseDb", data);
        }
    }

    @PluginMethod
    public void setMonitoredPackages(PluginCall call) {
        JSArray arr = call.getArray("packages");
        Set<String> pkgs = new HashSet<>();
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                String p = arr.optString(i, "");
                if (!p.trim().isEmpty()) {
                    pkgs.add(p.trim());
                }
            }
        }
        NotificationReaderService.saveMonitoredPackages(getContext(), pkgs);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("count", pkgs.size());
        call.resolve(ret);
    }

    private boolean isNotifListenerEnabledInternal() {
        String flat = Settings.Secure.getString(getContext().getContentResolver(), "enabled_notification_listeners");
        ComponentName cn = new ComponentName(getContext(), NotificationReaderService.class);
        return flat != null && flat.contains(cn.flattenToString());
    }

    private boolean isBatteryIgnoredInternal() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    private boolean isOverlayGrantedInternal() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(getContext());
    }

    private boolean isLocationGrantedInternal() {
        return getContext().checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            || getContext().checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean isContactsAndSmsGrantedInternal() {
        return getContext().checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED
            && getContext().checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
            && getContext().checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean isPostNotificationsGrantedInternal() {
        if (Build.VERSION.SDK_INT < 33) return true;
        return getContext().checkSelfPermission("android.permission.POST_NOTIFICATIONS") == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void getPermissionStatuses(PluginCall call) {
        boolean notifListener = false;
        boolean postNotif = true;
        boolean mic = false;
        boolean battery = false;
        boolean overlay = false;
        boolean gps = false;
        boolean contactsSms = false;
        try {
            notifListener = isNotifListenerEnabledInternal();
            postNotif = isPostNotificationsGrantedInternal();
            mic = getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
            battery = isBatteryIgnoredInternal();
            overlay = isOverlayGrantedInternal();
            gps = isLocationGrantedInternal();
            contactsSms = isContactsAndSmsGrantedInternal();
        } catch (Exception ignored) {
        }

        JSObject ret = new JSObject();
        ret.put("notifications", notifListener && postNotif);
        ret.put("notificationListener", notifListener);
        ret.put("postNotifications", postNotif);
        ret.put("microphone", mic);
        ret.put("background247", battery);
        ret.put("batteryUnrestricted", battery);
        ret.put("lockScreen", overlay);
        ret.put("overlay", overlay);
        ret.put("gps", gps);
        ret.put("installedApps", true);
        ret.put("contactsAndSms", contactsSms);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestPostNotificationsPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && !isPostNotificationsGrantedInternal()) {
            requestPermissionForAlias("postNotifications", call, "postNotificationsPermissionCallback");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("granted", isPostNotificationsGrantedInternal());
        call.resolve(ret);
    }

    @PermissionCallback
    private void postNotificationsPermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", isPostNotificationsGrantedInternal());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestLocationPermission(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "onlyLocationPermissionCallback");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("granted", true);
        call.resolve(ret);
    }

    @PermissionCallback
    private void onlyLocationPermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", isLocationGrantedInternal());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestContactsAndSmsPermissions(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !isContactsAndSmsGrantedInternal()) {
            requestPermissionForAlias("contactsSms", call, "contactsSmsPermissionCallback");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("granted", isContactsAndSmsGrantedInternal());
        call.resolve(ret);
    }

    @PermissionCallback
    private void contactsSmsPermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", isContactsAndSmsGrantedInternal());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestNotificationAccess(PluginCall call) {
        Activity activity = getActivity();
        if (activity != null && Build.VERSION.SDK_INT >= 33 && !isPostNotificationsGrantedInternal()) {
            activity.requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1092);
        }
        Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        JSObject ret = new JSObject();
        ret.put("granted", isNotifListenerEnabledInternal());
        call.resolve(ret);
    }

    @PluginMethod
    public void isNotificationAccessEnabled(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("enabled", isNotifListenerEnabledInternal());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestOverlayPermission(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:" + ctx.getPackageName())
            );
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);
        }
        JSObject ret = new JSObject();
        ret.put("granted", isOverlayGrantedInternal());
        call.resolve(ret);
    }

    @PluginMethod
    public void isOverlayPermissionGranted(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", isOverlayGrantedInternal());
        call.resolve(ret);
    }

    @PluginMethod
    public void isBatteryOptimizationIgnored(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ignored", isBatteryIgnoredInternal());
        call.resolve(ret);
    }

    @PluginMethod
    public void isMicrophoneGranted(PluginCall call) {
        boolean granted = getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestMicrophonePermission(PluginCall call) {
        boolean granted = getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if (!granted && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            requestPermissionForAlias("microphone", call, "microphonePermissionCallback");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PermissionCallback
    private void microphonePermissionCallback(PluginCall call) {
        boolean granted = getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if (granted) {
            try {
                Intent serviceIntent = new Intent(getContext(), AiForegroundService.class);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    getContext().startForegroundService(serviceIntent);
                } else {
                    getContext().startService(serviceIntent);
                }
            } catch (Exception ignored) {
            }
        }
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void isDeviceLocked(PluginCall call) {
        KeyguardManager km = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
        boolean locked = km != null && km.isKeyguardLocked();
        JSObject ret = new JSObject();
        ret.put("locked", locked);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestBiometricUnlockForOrders(PluginCall call) {
        Activity activity = getActivity();
        KeyguardManager km = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
        if (activity != null && km != null && km.isKeyguardLocked() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            km.requestDismissKeyguard(activity, new KeyguardManager.KeyguardDismissCallback() {
                @Override
                public void onDismissSucceeded() {
                    JSObject ret = new JSObject();
                    ret.put("unlocked", true);
                    call.resolve(ret);
                }

                @Override
                public void onDismissCancelled() {
                    JSObject ret = new JSObject();
                    ret.put("unlocked", false);
                    call.resolve(ret);
                }

                @Override
                public void onDismissError() {
                    JSObject ret = new JSObject();
                    ret.put("unlocked", false);
                    call.resolve(ret);
                }
            });
            return;
        }
        JSObject ret = new JSObject();
        ret.put("unlocked", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void setLockScreenAssistantConfig(PluginCall call) {
        AiForegroundService.lockScreenAssistantEnabled = call.getBoolean("enabled", true);
        AiForegroundService.sensitivityBoostPercent = call.getInt("sensitivityBoost", 0);
        AiForegroundService.minNoiseDb = call.getInt("minNoiseDb", 40);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void showLockScreenOverlay(PluginCall call) {
        boolean visible = call.getBoolean("visible", true);
        Activity activity = getActivity();

        if (!visible) {
            pendingLockScreenWake = null;
            pendingLockScreenWakeDetected = false;
            pendingLockScreenRemainder = null;
            AiForegroundService.hideOverlayBubble(getContext());
            emitLockScreenWakeEvent(false, false, null);
            if (activity instanceof MainActivity) {
                ((MainActivity) activity).setLockScreenOverlayActive(false);
            }
            if (activity != null) {
                KeyguardManager km = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
                if (km != null && km.isKeyguardLocked()) {
                    activity.runOnUiThread(() -> activity.moveTaskToBack(true));
                }
            }
            JSObject ret = new JSObject();
            ret.put("shown", false);
            call.resolve(ret);
            return;
        }

        if (AiForegroundService.lockScreenAssistantEnabled) {
            AiForegroundService.setWakeListenerPaused(true);
            AiForegroundService.showOverlayBubble(getContext());
            if (activity instanceof MainActivity) {
                ((MainActivity) activity).setLockScreenOverlayActive(true);
            }
            Intent wakeIntent = new Intent(getContext(), MainActivity.class);
            wakeIntent.putExtra(MainActivity.EXTRA_LOCK_SCREEN_WAKE, true);
            wakeIntent.putExtra(MainActivity.EXTRA_WAKE_WORD_DETECTED, true);
            wakeIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            getContext().startActivity(wakeIntent);
        }
        JSObject ret = new JSObject();
        ret.put("shown", AiForegroundService.lockScreenAssistantEnabled);
        call.resolve(ret);
    }

    @PluginMethod
    public void showFloatingBubble(PluginCall call) {
        boolean visible = call.getBoolean("visible", false);
        try {
            Intent serviceIntent = new Intent(getContext(), AiForegroundService.class);
            if (visible) {
                serviceIntent.setAction(AiForegroundService.ACTION_SHOW_BUBBLE);
            } else {
                serviceIntent.setAction(AiForegroundService.ACTION_HIDE_BUBBLE);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(serviceIntent);
            } else {
                getContext().startService(serviceIntent);
            }
        } catch (Exception ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("shown", visible);
        call.resolve(ret);
    }

    private String extractAppIconBase64(PackageManager pm, ApplicationInfo appInfo) {
        try {
            Drawable drawable = pm.getApplicationIcon(appInfo);
            if (drawable == null) return "";
            final int size = 48;
            Bitmap bitmap;
            if (drawable instanceof BitmapDrawable && ((BitmapDrawable) drawable).getBitmap() != null) {
                Bitmap src = ((BitmapDrawable) drawable).getBitmap();
                bitmap = Bitmap.createScaledBitmap(src, size, size, true);
            } else {
                bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(bitmap);
                drawable.setBounds(0, 0, canvas.getWidth(), canvas.getHeight());
                drawable.draw(canvas);
            }
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            bitmap.compress(Bitmap.CompressFormat.PNG, 80, baos);
            byte[] bytes = baos.toByteArray();
            if (!bitmap.isRecycled()) {
                bitmap.recycle();
            }
            return "data:image/png;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP);
        } catch (Throwable ignored) {
            return "";
        }
    }

    @PluginMethod
    public void getInstalledApps(PluginCall call) {
        JSArray appsArray = new JSArray();
        try {
            PackageManager pm = getContext().getPackageManager();
            List<ApplicationInfo> packages = pm.getInstalledApplications(PackageManager.GET_META_DATA);

            for (ApplicationInfo appInfo : packages) {
                try {
                    boolean isSystem = (appInfo.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
                    CharSequence rawLabel = pm.getApplicationLabel(appInfo);
                    String label = rawLabel != null ? rawLabel.toString() : appInfo.packageName;
                    String pkg = appInfo.packageName != null ? appInfo.packageName : "";

                    JSObject obj = new JSObject();
                    obj.put("packageName", pkg);
                    obj.put("name", label);
                    obj.put("isSystem", isSystem);
                    obj.put("installed", true);
                    obj.put("selected", pkg.contains("zalo") || pkg.contains("VCB") || pkg.contains("mbmobile"));
                    obj.put("category", isSystem ? "system" : (pkg.contains("bank") || pkg.contains("VCB") || pkg.contains("momo") ? "bank" : "social"));
                    String iconBase64 = extractAppIconBase64(pm, appInfo);
                    if (!iconBase64.isEmpty()) {
                        obj.put("iconBase64", iconBase64);
                    }
                    appsArray.put(obj);
                } catch (Throwable ignored) {
                }
            }
        } catch (Throwable ignored) {
        }

        JSObject ret = new JSObject();
        ret.put("apps", appsArray);
        call.resolve(ret);
    }

    @PluginMethod
    @SuppressLint("BatteryLife")
    public void requestIgnoreBatteryOptimization(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (pm != null && !pm.isIgnoringBatteryOptimizations(ctx.getPackageName())) {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                intent.setData(Uri.parse("package:" + ctx.getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(intent);
            }
        }
        JSObject ret = new JSObject();
        ret.put("requested", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void openAppByPackage(PluginCall call) {
        String pkg = call.getString("packageName", "");
        PackageManager pm = getContext().getPackageManager();
        Intent launchIntent = pm.getLaunchIntentForPackage(pkg);
        boolean opened = false;
        if (launchIntent != null) {
            launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(launchIntent);
            opened = true;
        }
        JSObject ret = new JSObject();
        ret.put("opened", opened);
        call.resolve(ret);
    }

    @PluginMethod
    public void openZaloChat(PluginCall call) {
        String phone = call.getString("phone", "");
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse("https://zalo.me/" + phone));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        JSObject ret = new JSObject();
        ret.put("opened", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void findAndCallContact(PluginCall call) {
        String query = call.getString("query", "");
        String fallbackPhone = call.getString("fallbackPhone", "");
        String matchedPhone = fallbackPhone;
        String matchedName = query;

        if (getContext().checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED) {
            Cursor cursor = getContext().getContentResolver().query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                new String[]{ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER},
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " LIKE ?",
                new String[]{"%" + query + "%"},
                null
            );
            if (cursor != null) {
                if (cursor.moveToFirst()) {
                    matchedName = cursor.getString(0);
                    matchedPhone = cursor.getString(1);
                }
                cursor.close();
            }
        }

        boolean called = false;
        if (matchedPhone != null && !matchedPhone.isEmpty()) {
            String action = getContext().checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
                ? Intent.ACTION_CALL
                : Intent.ACTION_DIAL;
            Intent intent = new Intent(action, Uri.parse("tel:" + matchedPhone));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            called = true;
        }

        JSObject ret = new JSObject();
        ret.put("called", called);
        ret.put("name", matchedName);
        ret.put("phone", matchedPhone);
        call.resolve(ret);
    }

    @PluginMethod
    public void sendSms(PluginCall call) {
        String phone = call.getString("phone", "");
        String message = call.getString("message", "");
        boolean sent = false;
        if (!phone.isEmpty() && getContext().checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED) {
            try {
                SmsManager smsManager = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    ? getContext().getSystemService(SmsManager.class)
                    : SmsManager.getDefault();
                if (smsManager != null) {
                    smsManager.sendTextMessage(phone, null, message, null, null);
                    sent = true;
                }
            } catch (Exception ignored) {
                sent = false;
            }
        }
        JSObject ret = new JSObject();
        ret.put("sent", sent);
        call.resolve(ret);
    }

    @PluginMethod
    public void startWakeWordService(PluginCall call) {
        try {
            Intent serviceIntent = new Intent(getContext(), AiForegroundService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(serviceIntent);
            } else {
                getContext().startService(serviceIntent);
            }
        } catch (Exception ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("active", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopWakeWordService(PluginCall call) {
        AiForegroundService.hideOverlayBubble(getContext());
        getContext().stopService(new Intent(getContext(), AiForegroundService.class));
        JSObject ret = new JSObject();
        ret.put("active", false);
        call.resolve(ret);
    }

    @PluginMethod
    @SuppressLint("MissingPermission")
    public void scanBluetoothPrinters(PluginCall call) {
        JSArray devices = new JSArray();
        BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
        if (adapter != null && adapter.isEnabled()) {
            Set<BluetoothDevice> bonded = adapter.getBondedDevices();
            if (bonded != null) {
                for (BluetoothDevice device : bonded) {
                    JSObject obj = new JSObject();
                    obj.put("name", device.getName() != null ? device.getName() : "Bluetooth Printer");
                    obj.put("address", device.getAddress());
                    devices.put(obj);
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("devices", devices);
        call.resolve(ret);
    }

    @PluginMethod
    @SuppressLint("MissingPermission")
    public void printEscPos(PluginCall call) {
        String address = call.getString("address", "");
        String text = call.getString("text", "");
        boolean printed = false;
        try {
            BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
            if (adapter != null && !address.isEmpty()) {
                BluetoothDevice device = adapter.getRemoteDevice(address);
                BluetoothSocket socket = device.createRfcommSocketToServiceRecord(SPP_UUID);
                socket.connect();
                OutputStream os = socket.getOutputStream();
                os.write((text + "\n\n\n").getBytes(StandardCharsets.UTF_8));
                os.flush();
                socket.close();
                printed = true;
            }
        } catch (Exception ignored) {
            printed = false;
        }
        JSObject ret = new JSObject();
        ret.put("printed", printed);
        call.resolve(ret);
    }

    @PluginMethod
    public void getCurrentGpsLocation(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "locationPermissionCallback");
            return;
        }
        resolveNativeLocation(call);
    }

    @PermissionCallback
    private void locationPermissionCallback(PluginCall call) {
        if (getPermissionState("location") == PermissionState.GRANTED) {
            resolveNativeLocation(call);
        } else {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("permissionDenied", true);
            ret.put("message", "Chưa cấp quyền Vị trí (GPS) trong cài đặt ứng dụng.");
            call.resolve(ret);
        }
    }

    @SuppressLint("MissingPermission")
    private void resolveNativeLocation(PluginCall call) {
        try {
            LocationManager lm = (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) {
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("message", "Không tìm thấy dịch vụ định vị trên máy.");
                call.resolve(ret);
                return;
            }

            Location best = null;
            for (String provider : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER}) {
                try {
                    if (lm.isProviderEnabled(provider)) {
                        Location loc = lm.getLastKnownLocation(provider);
                        if (loc != null && (best == null || loc.getTime() > best.getTime())) {
                            best = loc;
                        }
                    }
                } catch (Exception ignored) {
                }
            }

            if (best != null && (System.currentTimeMillis() - best.getTime()) < 180000L) {
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("lat", best.getLatitude());
                ret.put("lon", best.getLongitude());
                ret.put("accuracy", best.getAccuracy());
                call.resolve(ret);
                return;
            }

            final boolean[] settled = new boolean[]{false};
            final Handler handler = new Handler(Looper.getMainLooper());
            final Location fallbackLoc = best;
            final LocationListener listener = new LocationListener() {
                @Override
                public void onLocationChanged(Location location) {
                    if (settled[0]) return;
                    settled[0] = true;
                    try {
                        lm.removeUpdates(this);
                    } catch (Exception ignored) {
                    }
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("lat", location.getLatitude());
                    ret.put("lon", location.getLongitude());
                    ret.put("accuracy", location.getAccuracy());
                    call.resolve(ret);
                }

                @Override
                public void onStatusChanged(String provider, int status, Bundle extras) {}

                @Override
                public void onProviderEnabled(String provider) {}

                @Override
                public void onProviderDisabled(String provider) {}
            };

            if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 0, 0, listener, Looper.getMainLooper());
            }
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 0, 0, listener, Looper.getMainLooper());
            }

            handler.postDelayed(() -> {
                if (settled[0]) return;
                settled[0] = true;
                try {
                    lm.removeUpdates(listener);
                } catch (Exception ignored) {
                }
                JSObject ret = new JSObject();
                if (fallbackLoc != null) {
                    ret.put("ok", true);
                    ret.put("lat", fallbackLoc.getLatitude());
                    ret.put("lon", fallbackLoc.getLongitude());
                    ret.put("accuracy", fallbackLoc.getAccuracy());
                } else {
                    ret.put("ok", false);
                    ret.put("message", "GPS chưa bắt được tín hiệu, anh kiểm tra Vị trí/Location đang bật nhé.");
                }
                call.resolve(ret);
            }, 6000);
        } catch (Exception ex) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("message", "Không thể đọc tọa độ GPS trên thiết bị.");
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void isGpsEnabled(PluginCall call) {
        boolean enabled = false;
        try {
            LocationManager lm = (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
            if (lm != null) {
                enabled = lm.isProviderEnabled(LocationManager.GPS_PROVIDER)
                    || lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
            }
        } catch (Exception ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("enabled", enabled);
        call.resolve(ret);
    }

    @PluginMethod
    public void openLocationSettings(PluginCall call) {
        boolean opened = false;
        try {
            Intent intent = new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            opened = true;
        } catch (Exception ignored) {
            opened = false;
        }
        JSObject ret = new JSObject();
        ret.put("opened", opened);
        call.resolve(ret);
    }

    @PluginMethod
    public void openGoogleMapsDirections(PluginCall call) {
        Double originLat = call.getDouble("originLat");
        Double originLon = call.getDouble("originLon");
        Double destLat = call.getDouble("destLat");
        Double destLon = call.getDouble("destLon");
        String destQuery = call.getString("destQuery", "");
        String travelMode = call.getString("travelMode", "driving");

        String modeChar = "d";
        String urlMode = "driving";
        if ("bike".equals(travelMode)) {
            modeChar = "b";
            urlMode = "bicycling";
        } else if ("foot".equals(travelMode)) {
            modeChar = "w";
            urlMode = "walking";
        }

        boolean opened = false;
        try {
            String target = (destLat != null && destLon != null)
                ? (destLat + "," + destLon)
                : Uri.encode(destQuery);
            String originPart = (originLat != null && originLon != null)
                ? ("&origin=" + originLat + "," + originLon)
                : "";
            if (originLat == null || originLon == null) {
                Uri navUri = (destLat != null && destLon != null)
                    ? Uri.parse("google.navigation:q=" + destLat + "," + destLon + "&mode=" + modeChar)
                    : Uri.parse("google.navigation:q=" + Uri.encode(destQuery) + "&mode=" + modeChar);
                Intent mapIntent = new Intent(Intent.ACTION_VIEW, navUri);
                mapIntent.setPackage("com.google.android.apps.maps");
                mapIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(mapIntent);
                opened = true;
            } else {
                Uri dirUri = Uri.parse(
                    "https://www.google.com/maps/dir/?api=1" + originPart + "&destination=" + target + "&travelmode=" + urlMode
                );
                Intent mapIntent = new Intent(Intent.ACTION_VIEW, dirUri);
                mapIntent.setPackage("com.google.android.apps.maps");
                mapIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(mapIntent);
                opened = true;
            }
        } catch (Exception ignored) {
            try {
                String target = (destLat != null && destLon != null)
                    ? (destLat + "," + destLon)
                    : Uri.encode(destQuery);
                String originPart = (originLat != null && originLon != null)
                    ? ("&origin=" + originLat + "," + originLon)
                    : "";
                Intent webIntent = new Intent(
                    Intent.ACTION_VIEW,
                    Uri.parse("https://www.google.com/maps/dir/?api=1" + originPart + "&destination=" + target + "&travelmode=" + urlMode)
                );
                webIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(webIntent);
                opened = true;
            } catch (Exception ignored2) {
                opened = false;
            }
        }

        JSObject ret = new JSObject();
        ret.put("opened", opened);
        call.resolve(ret);
    }

    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        String rawUrl = call.getString("url", "").trim();
        boolean opened = false;
        if (rawUrl.startsWith("https://")) {
            try {
                Intent browserIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(rawUrl));
                browserIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(browserIntent);
                opened = true;
            } catch (Exception ignored) {
                opened = false;
            }
        }
        JSObject ret = new JSObject();
        ret.put("opened", opened);
        call.resolve(ret);
    }

    @PluginMethod
    public void startNativeSpeechRecognition(PluginCall call) {
        if (getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissionForAlias("microphone", call, "speechMicPermissionCallback");
            return;
        }
        startNativeSpeechInternal(call);
    }

    @PermissionCallback
    private void speechMicPermissionCallback(PluginCall call) {
        if (getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startNativeSpeechInternal(call);
        } else {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("permissionDenied", true);
            call.resolve(ret);
        }
    }

    private void startNativeSpeechInternal(PluginCall call) {
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                if (!SpeechRecognizer.isRecognitionAvailable(getContext())) {
                    JSObject ret = new JSObject();
                    ret.put("started", false);
                    ret.put("unavailable", true);
                    call.resolve(ret);
                    return;
                }
                AiForegroundService.setWakeListenerPaused(true);
                if (speechRecognizer != null) {
                    try {
                        speechRecognizer.destroy();
                    } catch (Exception ignored) {
                    }
                    speechRecognizer = null;
                }
                speechRecognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
                speechRecognizer.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onReadyForSpeech(Bundle params) {
                        isSpeechActive = true;
                    }

                    @Override
                    public void onBeginningOfSpeech() {}

                    @Override
                    public void onRmsChanged(float rmsdB) {}

                    @Override
                    public void onBufferReceived(byte[] buffer) {}

                    @Override
                    public void onEndOfSpeech() {}

                    @Override
                    public void onError(int error) {
                        isSpeechActive = false;
                        if (!AiForegroundService.isOverlayBubbleVisible()) {
                            AiForegroundService.setWakeListenerPaused(false);
                        }
                        JSObject err = new JSObject();
                        err.put("code", error);
                        notifyListeners("nativeSpeechError", err);
                    }

                    @Override
                    public void onResults(Bundle results) {
                        isSpeechActive = false;
                        if (!AiForegroundService.isOverlayBubbleVisible()) {
                            AiForegroundService.setWakeListenerPaused(false);
                        }
                        ArrayList<String> matches = results != null
                            ? results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            : null;
                        String text = (matches != null && !matches.isEmpty()) ? matches.get(0) : "";
                        JSObject data = new JSObject();
                        data.put("text", text);
                        data.put("isFinal", true);
                        notifyListeners("nativeSpeechResult", data);
                        notifyListeners("nativeSpeechEnd", new JSObject());
                    }

                    @Override
                    public void onPartialResults(Bundle partialResults) {
                        ArrayList<String> matches = partialResults != null
                            ? partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            : null;
                        if (matches != null && !matches.isEmpty()) {
                            JSObject data = new JSObject();
                            data.put("text", matches.get(0));
                            data.put("isFinal", false);
                            notifyListeners("nativeSpeechResult", data);
                        }
                    }

                    @Override
                    public void onEvent(int eventType, Bundle params) {}
                });

                Intent recIntent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                recIntent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                recIntent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "vi-VN");
                recIntent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
                recIntent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                speechRecognizer.startListening(recIntent);
                isSpeechActive = true;

                JSObject ret = new JSObject();
                ret.put("started", true);
                call.resolve(ret);
            } catch (Exception ex) {
                isSpeechActive = false;
                if (!AiForegroundService.isOverlayBubbleVisible()) {
                    AiForegroundService.setWakeListenerPaused(false);
                }
                JSObject ret = new JSObject();
                ret.put("started", false);
                ret.put("unavailable", true);
                call.resolve(ret);
            }
        });
    }

    @PluginMethod
    public void stopNativeSpeechRecognition(PluginCall call) {
        new Handler(Looper.getMainLooper()).post(() -> {
            isSpeechActive = false;
            if (speechRecognizer != null) {
                try {
                    speechRecognizer.stopListening();
                    speechRecognizer.cancel();
                    speechRecognizer.destroy();
                } catch (Exception ignored) {
                }
                speechRecognizer = null;
            }
            if (!AiForegroundService.isOverlayBubbleVisible()) {
                AiForegroundService.setWakeListenerPaused(false);
            }
            JSObject ret = new JSObject();
            ret.put("stopped", true);
            call.resolve(ret);
        });
    }

    private static final String API_VAULT_PREFS = "vl_secure_api_vault";
    private static final String API_VAULT_KEY = "api_slots_enc";
    private static final String ANDROID_KEY_ALIAS = "ViLuongApiVaultAesKey";

    private SecretKey getOrCreateVaultSecretKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(ANDROID_KEY_ALIAS)) {
            KeyStore.Entry entry = ks.getEntry(ANDROID_KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }
        KeyGenerator keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            ANDROID_KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build();
        keyGen.init(spec);
        return keyGen.generateKey();
    }

    @PluginMethod
    public void saveSecureApiKeys(PluginCall call) {
        String payload = call.getString("payload", "");
        SharedPreferences prefs = getContext().getSharedPreferences(API_VAULT_PREFS, Context.MODE_PRIVATE);
        boolean encrypted = false;
        try {
            SecretKey key = getOrCreateVaultSecretKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key);
            byte[] iv = cipher.getIV();
            byte[] cipherBytes = cipher.doFinal(payload.getBytes(StandardCharsets.UTF_8));
            byte[] combined = new byte[1 + iv.length + cipherBytes.length];
            combined[0] = (byte) iv.length;
            System.arraycopy(iv, 0, combined, 1, iv.length);
            System.arraycopy(cipherBytes, 0, combined, 1 + iv.length, cipherBytes.length);
            String encoded = Base64.encodeToString(combined, Base64.NO_WRAP);
            prefs.edit().putString(API_VAULT_KEY, encoded).putBoolean("is_enc", true).apply();
            encrypted = true;
        } catch (Exception ignored) {
            prefs.edit().putString(API_VAULT_KEY, payload).putBoolean("is_enc", false).apply();
        }
        JSObject ret = new JSObject();
        ret.put("saved", true);
        ret.put("encrypted", encrypted);
        call.resolve(ret);
    }

    @PluginMethod
    public void loadSecureApiKeys(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences(API_VAULT_PREFS, Context.MODE_PRIVATE);
        String raw = prefs.getString(API_VAULT_KEY, "");
        boolean isEnc = prefs.getBoolean("is_enc", false);
        String resultPayload = "";
        if (raw != null && !raw.isEmpty()) {
            if (!isEnc) {
                resultPayload = raw;
            } else {
                try {
                    byte[] combined = Base64.decode(raw, Base64.NO_WRAP);
                    int ivLen = combined[0] & 0xFF;
                    byte[] iv = new byte[ivLen];
                    byte[] cipherBytes = new byte[combined.length - 1 - ivLen];
                    System.arraycopy(combined, 1, iv, 0, ivLen);
                    System.arraycopy(combined, 1 + ivLen, cipherBytes, 0, cipherBytes.length);
                    SecretKey key = getOrCreateVaultSecretKey();
                    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                    cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
                    byte[] plain = cipher.doFinal(cipherBytes);
                    resultPayload = new String(plain, StandardCharsets.UTF_8);
                } catch (Exception ignored) {
                    resultPayload = "";
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("payload", resultPayload);
        ret.put("encrypted", isEnc);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearSecureApiKeys(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences(API_VAULT_PREFS, Context.MODE_PRIVATE);
        prefs.edit().clear().apply();
        JSObject ret = new JSObject();
        ret.put("cleared", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestAddQuickSettingsTile(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            try {
                android.app.StatusBarManager sbm = getContext().getSystemService(android.app.StatusBarManager.class);
                if (sbm != null) {
                    ComponentName tileComponent = new ComponentName(getContext(), QuickAssistantTileService.class);
                    android.graphics.drawable.Icon tileIcon = android.graphics.drawable.Icon.createWithResource(
                        getContext(),
                        android.R.drawable.ic_btn_speak_now
                    );
                    sbm.requestAddTileService(
                        tileComponent,
                        getContext().getString(R.string.quick_tile_label),
                        tileIcon,
                        getContext().getMainExecutor(),
                        resultCode -> {
                            JSObject ret = new JSObject();
                            ret.put("requested", true);
                            ret.put("message", "Đã gửi yêu cầu ghim ô OK Trợ lý AI vào thanh Quick Settings Android.");
                            call.resolve(ret);
                        }
                    );
                    return;
                }
            } catch (Exception ignored) {
            }
        }
        JSObject ret = new JSObject();
        ret.put("requested", false);
        ret.put("message", "Anh kéo thanh thông báo Android từ trên xuống, bấm Sửa (cây bút) và kéo ô OK Trợ lý AI lên nhé.");
        call.resolve(ret);
    }

    @PluginMethod
    public void replayLastNotificationTenTimes(PluginCall call) {
        String fallbackText = call.getString("fallbackText", "");
        NotificationReaderService.replayLastNotificationTenTimes(getContext(), fallbackText);
        JSObject ret = new JSObject();
        ret.put("started", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void syncNotificationTtsConfig(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", true);
        int volume = call.getInt("volume", 90);
        String persona = call.getString("persona", "gentle_girl");
        NotificationReaderService.saveTtsConfig(getContext(), enabled, volume, persona);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getRecentNativeNotifications(PluginCall call) {
        List<org.json.JSONObject> stored = NotificationReaderService.getStoredRecentNotifications(getContext());
        JSArray arr = new JSArray();
        for (org.json.JSONObject item : stored) {
            try {
                JSObject jsItem = new JSObject();
                jsItem.put("uniqueKey", item.optString("uniqueKey", ""));
                jsItem.put("notifId", item.optInt("notifId", 0));
                jsItem.put("postTime", item.optLong("postTime", 0L));
                jsItem.put("packageName", item.optString("packageName", ""));
                jsItem.put("appName", item.optString("appName", ""));
                jsItem.put("sender", item.optString("sender", ""));
                jsItem.put("message", item.optString("message", ""));
                jsItem.put("logLine", item.optString("logLine", ""));
                jsItem.put("timestamp", item.optLong("timestamp", 0L));
                arr.put(jsItem);
            } catch (Exception ignored) {
            }
        }
        JSObject ret = new JSObject();
        ret.put("items", arr);
        call.resolve(ret);
    }

    @PluginMethod
    public void speakNativeTts(PluginCall call) {
        String text = call.getString("text", "");
        boolean interruptCurrent = call.getBoolean("interrupt", true);
        if (!text.trim().isEmpty()) {
            NotificationReaderService.enqueueNotificationSpeech(getContext(), text.trim(), interruptCurrent);
        }
        JSObject ret = new JSObject();
        ret.put("spoken", !text.trim().isEmpty());
        call.resolve(ret);
    }
            }
            
