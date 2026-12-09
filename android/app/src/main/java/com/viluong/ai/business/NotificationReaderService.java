package com.viluong.ai.business;

import android.app.Notification;
import android.app.Person;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Parcelable;
import android.os.PowerManager;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Queue;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicLong;

public class NotificationReaderService extends NotificationListenerService implements TextToSpeech.OnInitListener {
    private static final String TAG = "NotificationReader";
    public static final String PREFS_NAME = "vl_bridge_prefs";
    public static final String KEY_MONITORED_PACKAGES = "monitored_packages";
    public static final String KEY_DISABLED_PACKAGES = "disabled_packages";
    public static final String KEY_LAST_NOTIFICATION_SPOKEN = "last_notification_spoken";
    public static final String KEY_RECENT_NOTIF_JSON = "recent_notifications_json";
    public static final String KEY_TTS_ENABLED = "notif_tts_enabled";
    public static final String KEY_TTS_VOLUME = "notif_tts_volume";
    public static final String KEY_TTS_PERSONA = "notif_tts_persona";

    private static final long DEDUPE_WINDOW_MS = 3000L;
    private static final int MAX_STORED_RECENT = 20;

    private static final Set<String> DEFAULT_IMPORTANT_PACKAGES = new HashSet<>(Arrays.asList(
        "com.zing.zalo",
        "com.facebook.orca",
        "com.facebook.mlite",
        "com.facebook.katana",
        "com.VCB",
        "com.mbmobile",
        "vn.com.techcombank.bb.app",
        "com.mservice.momotransfer",
        "com.vnpay.bidv",
        "com.tpb.mb.gprsandroid",
        "com.vietinbank.ipay",
        "mobile.acb.com.vn",
        "com.android.mms"
    ));

    private static volatile NotificationReaderService activeInstance;
    private static volatile boolean listenerConnected = false;

    // Fallback TTS instance if NotificationReaderService is temporarily disconnected while testing from UI
    private static volatile TextToSpeech fallbackTts;
    private static volatile boolean fallbackTtsReady = false;
    private static final Queue<String> speechQueue = new ConcurrentLinkedQueue<>();
    private static final AtomicLong utteranceCounter = new AtomicLong(0L);
    private static volatile boolean isSpeaking = false;
    private static volatile boolean isReplayBatchActive = false;
    private static volatile String activeUtteranceId = null;
    private static volatile Runnable activeWatchdogRunnable = null;
    private static final Handler sharedMainHandler = new Handler(Looper.getMainLooper());
    private static AudioFocusRequest activeAudioFocusRequest = null;

    // Deduplication cache: key = notifId + "|" + text -> timestamp. Expired after 3 seconds.
    private final ConcurrentHashMap<String, Long> recentMessageCache = new ConcurrentHashMap<>();
    private Handler mainHandler;
    private TextToSpeech tts;
    private volatile boolean ttsReady = false;
    private PowerManager.WakeLock speechWakeLock;

    public static boolean isListenerConnected() {
        return listenerConnected && activeInstance != null;
    }

    public static void ensureRebindIfPermitted(Context context) {
        if (context == null) return;
        try {
            String flat = android.provider.Settings.Secure.getString(
                context.getContentResolver(),
                "enabled_notification_listeners"
            );
            ComponentName cn = new ComponentName(context, NotificationReaderService.class);
            if (flat != null && flat.contains(cn.flattenToString()) && !isListenerConnected()) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    requestRebind(cn);
                }
            }
        } catch (Exception ignored) {
        }
    }

    private static void ensureForegroundServiceAlive(Context context) {
        if (context == null) return;
        try {
            Intent svc = new Intent(context, AiForegroundService.class);
            svc.setAction(AiForegroundService.ACTION_KEEP_NOTIF_ALIVE);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(svc);
            } else {
                context.startService(svc);
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        mainHandler = new Handler(Looper.getMainLooper());
        initServiceTts();
        ensureForegroundServiceAlive(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        activeInstance = this;
        if (tts == null) {
            initServiceTts();
        }
        ensureForegroundServiceAlive(this);
        return START_STICKY;
    }

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        activeInstance = this;
        listenerConnected = true;
        Log.i(TAG, "NotificationListenerService connected");
        ensureForegroundServiceAlive(this);
        if (tts == null) {
            initServiceTts();
        }
        drainSpeechQueueOnMain(this);
    }

    @Override
    public void onListenerDisconnected() {
        listenerConnected = false;
        Log.w(TAG, "NotificationListenerService disconnected - requesting rebind");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                requestRebind(new ComponentName(this, NotificationReaderService.class));
            } catch (Exception ignored) {
            }
        }
        if (mainHandler != null) {
            mainHandler.postDelayed(() -> ensureRebindIfPermitted(getApplicationContext()), 2000L);
        }
        super.onListenerDisconnected();
    }

    private void initServiceTts() {
        try {
            if (tts != null) {
                try {
                    tts.stop();
                    tts.shutdown();
                } catch (Exception ignored) {
                }
            }
            ttsReady = false;
            tts = new TextToSpeech(getApplicationContext(), this);
        } catch (Exception e) {
            Log.e(TAG, "Failed to init TextToSpeech", e);
        }
    }

    @Override
    public void onInit(int status) {
        if (status == TextToSpeech.SUCCESS && tts != null) {
            int res = tts.setLanguage(new Locale("vi", "VN"));
            if (res == TextToSpeech.LANG_MISSING_DATA || res == TextToSpeech.LANG_NOT_SUPPORTED) {
                res = tts.setLanguage(Locale.getDefault());
            }
            ttsReady = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED;
            configureTtsEngine(this, tts);
            if (ttsReady) {
                drainSpeechQueueOnMain(this);
            }
        } else {
            ttsReady = false;
        }
    }

    private static void configureTtsEngine(Context context, TextToSpeech engine) {
        if (engine == null) return;
        try {
            AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
            engine.setAudioAttributes(attrs);
        } catch (Exception ignored) {
        }

        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String persona = prefs.getString(KEY_TTS_PERSONA, "gentle_girl");
        float pitch = 1.08f;
        float rate = 1.0f;
        if ("northern_standard".equals(persona)) {
            pitch = 1.0f;
            rate = 1.0f;
        } else if ("deep_male".equals(persona)) {
            pitch = 0.85f;
            rate = 1.0f;
        } else if ("stephen_chow".equals(persona)) {
            pitch = 1.18f;
            rate = 1.08f;
        } else if ("kid_cheerful".equals(persona)) {
            pitch = 1.35f;
            rate = 1.04f;
        }
        try {
            engine.setPitch(pitch);
            engine.setSpeechRate(rate);
        } catch (Exception ignored) {
        }

        engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String utteranceId) {
                if (utteranceId != null && utteranceId.equals(activeUtteranceId)) {
                    isSpeaking = true;
                }
            }

            @Override
            public void onDone(String utteranceId) {
                sharedMainHandler.post(() -> {
                    if (utteranceId != null && utteranceId.equals(activeUtteranceId)) {
                        clearWatchdog();
                        activeUtteranceId = null;
                        isSpeaking = false;
                        if (speechQueue.isEmpty()) {
                            isReplayBatchActive = false;
                            abandonAudioFocus(context);
                            releaseSpeechWakeLock();
                        }
                        drainSpeechQueueOnMain(context);
                    }
                });
            }

            @Override
            @Deprecated
            public void onError(String utteranceId) {
                onError(utteranceId, TextToSpeech.ERROR);
            }

            @Override
            public void onError(String utteranceId, int errorCode) {
                sharedMainHandler.post(() -> {
                    if (utteranceId == null || utteranceId.equals(activeUtteranceId)) {
                        clearWatchdog();
                        activeUtteranceId = null;
                        isSpeaking = false;
                        try {
                            engine.stop();
                        } catch (Exception ignored) {
                        }
                        if (speechQueue.isEmpty()) {
                            isReplayBatchActive = false;
                            abandonAudioFocus(context);
                            releaseSpeechWakeLock();
                        }
                        drainSpeechQueueOnMain(context);
                    }
                });
            }

            @Override
            public void onStop(String utteranceId, boolean interrupted) {
                // Handled intentionally when tts.stop() precedes the next tts.speak()
            }
        });
    }

    private static void clearWatchdog() {
        if (activeWatchdogRunnable != null) {
            sharedMainHandler.removeCallbacks(activeWatchdogRunnable);
            activeWatchdogRunnable = null;
        }
    }

    private static void requestSpeechAudioFocus(Context context) {
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (activeAudioFocusRequest == null) {
                    AudioAttributes attrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build();
                    activeAudioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                        .setAudioAttributes(attrs)
                        .setAcceptsDelayedFocusGain(false)
                        .setWillPauseWhenDucked(false)
                        .build();
                }
                am.requestAudioFocus(activeAudioFocusRequest);
            } else {
                am.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
            }
        } catch (Exception ignored) {
        }
    }

    private static void abandonAudioFocus(Context context) {
        try {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && activeAudioFocusRequest != null) {
                am.abandonAudioFocusRequest(activeAudioFocusRequest);
            }
        } catch (Exception ignored) {
        }
    }

    private void acquireSpeechWakeLock() {
        try {
            if (speechWakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                if (pm != null) {
                    speechWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ViLuongAI::NotifTtsLock");
                }
            }
            if (speechWakeLock != null) {
                speechWakeLock.acquire(20000L);
            }
        } catch (Exception ignored) {
        }
    }

    private static void releaseSpeechWakeLock() {
        NotificationReaderService svc = activeInstance;
        if (svc != null && svc.speechWakeLock != null) {
            try {
                if (svc.speechWakeLock.isHeld()) {
                    svc.speechWakeLock.release();
                }
            } catch (Exception ignored) {
            }
        }
    }

    private static TextToSpeech resolveActiveTts(Context context) {
        NotificationReaderService svc = activeInstance;
        if (svc != null && svc.tts != null && svc.ttsReady) {
            return svc.tts;
        }
        if (fallbackTts != null && fallbackTtsReady) {
            return fallbackTts;
        }
        return null;
    }

    private static void ensureFallbackTtsInitialized(Context context) {
        NotificationReaderService svc = activeInstance;
        if (svc != null) {
            if (svc.tts == null) {
                svc.initServiceTts();
            }
            return;
        }
        if (fallbackTts == null) {
            Context appCtx = context.getApplicationContext();
            fallbackTts = new TextToSpeech(appCtx, status -> {
                if (status == TextToSpeech.SUCCESS && fallbackTts != null) {
                    int res = fallbackTts.setLanguage(new Locale("vi", "VN"));
                    if (res == TextToSpeech.LANG_MISSING_DATA || res == TextToSpeech.LANG_NOT_SUPPORTED) {
                        res = fallbackTts.setLanguage(Locale.getDefault());
                    }
                    fallbackTtsReady = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED;
                    configureTtsEngine(appCtx, fallbackTts);
                    if (fallbackTtsReady) {
                        drainSpeechQueueOnMain(appCtx);
                    }
                } else {
                    fallbackTtsReady = false;
                }
            });
        }
    }

    private static void drainSpeechQueueOnMain(Context context) {
        sharedMainHandler.post(() -> {
            if (isSpeaking) {
                return;
            }
            String nextText = speechQueue.poll();
            if (nextText == null || nextText.trim().isEmpty()) {
                isReplayBatchActive = false;
                abandonAudioFocus(context);
                releaseSpeechWakeLock();
                return;
            }

            TextToSpeech engine = resolveActiveTts(context);
            if (engine == null) {
                // Put back at head? Preserve FIFO by putting back only if engine still initializing
                Queue<String> temp = new ConcurrentLinkedQueue<>();
                temp.offer(nextText);
                temp.addAll(speechQueue);
                speechQueue.clear();
                speechQueue.addAll(temp);
                ensureFallbackTtsInitialized(context);
                return;
            }

            speakItemWithEngine(context, engine, nextText);
        });
    }

    private static void speakItemWithEngine(Context context, TextToSpeech engine, String text) {
        clearWatchdog();
        requestSpeechAudioFocus(context);
        configureTtsEngine(context, engine);

        if (activeInstance != null) {
            activeInstance.acquireSpeechWakeLock();
        }

        // CRITICAL: Always call tts.stop() before tts.speak() so TTS never gets stuck in speaking state
        try {
            engine.stop();
        } catch (Exception ignored) {
        }

        String uttId = "vl_notif_" + utteranceCounter.incrementAndGet() + "_" + System.currentTimeMillis();
        activeUtteranceId = uttId;
        isSpeaking = true;

        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        int volPct = prefs.getInt(KEY_TTS_VOLUME, 90);
        float vol01 = Math.max(0.15f, Math.min(1.0f, volPct / 100f));

        Bundle params = new Bundle();
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, vol01);
        params.putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, uttId);

        int result = TextToSpeech.ERROR;
        try {
            result = engine.speak(text, TextToSpeech.QUEUE_FLUSH, params, uttId);
        } catch (Exception e) {
            Log.e(TAG, "tts.speak exception", e);
        }

        if (result != TextToSpeech.SUCCESS) {
            activeUtteranceId = null;
            isSpeaking = false;
            Log.w(TAG, "tts.speak failed with code=" + result + ", reinitializing TTS");
            NotificationReaderService svc = activeInstance;
            if (svc != null) {
                svc.initServiceTts();
            }
            sharedMainHandler.postDelayed(() -> drainSpeechQueueOnMain(context), 450L);
            return;
        }

        long timeoutMs = Math.max(7000L, Math.min(25000L, text.length() * 115L + 3500L));
        activeWatchdogRunnable = () -> {
            if (uttId.equals(activeUtteranceId) && isSpeaking) {
                Log.w(TAG, "TTS utterance watchdog triggered for " + uttId);
                activeUtteranceId = null;
                isSpeaking = false;
                try {
                    engine.stop();
                } catch (Exception ignored) {
                }
                drainSpeechQueueOnMain(context);
            }
        };
        sharedMainHandler.postDelayed(activeWatchdogRunnable, timeoutMs);
    }

    public static void enqueueNotificationSpeech(Context context, String text, boolean interruptCurrent) {
        if (context == null || text == null || text.trim().isEmpty()) return;
        Context appCtx = context.getApplicationContext();
        String cleanText = text.trim();
        sharedMainHandler.post(() -> {
            if (interruptCurrent && isSpeaking) {
                // Stop stale/current speech immediately when interrupting so new urgent message speaks right away
                clearWatchdog();
                activeUtteranceId = null;
                isSpeaking = false;
                isReplayBatchActive = false;
                TextToSpeech engine = resolveActiveTts(appCtx);
                if (engine != null) {
                    try {
                        engine.stop();
                    } catch (Exception ignored) {
                    }
                }
            }
            speechQueue.offer(cleanText);
            drainSpeechQueueOnMain(appCtx);
        });
    }

    public static void replayLastNotificationTenTimes(Context context, String fallbackText) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        SharedPreferences prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String target = prefs.getString(KEY_LAST_NOTIFICATION_SPOKEN, "");
        if (target == null || target.trim().isEmpty()) {
            target = (fallbackText != null && !fallbackText.trim().isEmpty())
                ? fallbackText.trim()
                : "Thông báo từ Zalo. Khách hàng: Tin nhắn kiểm tra đọc thông báo.";
        }
        final String textToRepeat = target.trim();

        sharedMainHandler.post(() -> {
            clearWatchdog();
            activeUtteranceId = null;
            isSpeaking = false;
            speechQueue.clear();
            isReplayBatchActive = true;

            TextToSpeech engine = resolveActiveTts(appCtx);
            if (engine != null) {
                try {
                    engine.stop();
                } catch (Exception ignored) {
                }
            } else {
                ensureFallbackTtsInitialized(appCtx);
            }

            for (int i = 0; i < 10; i++) {
                speechQueue.offer(textToRepeat);
            }
            drainSpeechQueueOnMain(appCtx);
        });
    }

    public static void saveTtsConfig(Context context, boolean enabled, int volume, String persona) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit()
            .putBoolean(KEY_TTS_ENABLED, enabled)
            .putInt(KEY_TTS_VOLUME, volume)
            .putString(KEY_TTS_PERSONA, persona != null ? persona : "gentle_girl")
            .apply();
    }

    public static void saveMonitoredPackages(Context context, Set<String> packages, Set<String> disabledPackages) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        SharedPreferences.Editor editor = prefs.edit()
            .putStringSet(KEY_MONITORED_PACKAGES, new HashSet<>(packages));
        if (disabledPackages != null) {
            editor.putStringSet(KEY_DISABLED_PACKAGES, new HashSet<>(disabledPackages));
        }
        editor.apply();
    }

    public static void saveMonitoredPackages(Context context, Set<String> packages) {
        saveMonitoredPackages(context, packages, null);
    }

    private Set<String> loadMonitoredPackages() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        Set<String> saved = prefs.getStringSet(KEY_MONITORED_PACKAGES, null);
        if (saved != null && !saved.isEmpty()) {
            return saved;
        }
        return DEFAULT_IMPORTANT_PACKAGES;
    }

    private Set<String> loadDisabledPackages() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        Set<String> disabled = prefs.getStringSet(KEY_DISABLED_PACKAGES, null);
        return disabled != null ? disabled : new HashSet<>();
    }

    private boolean isPackageMonitored(String pkg, Set<String> monitored, Set<String> disabled) {
        if (disabled.contains(pkg)) return false;
        if (monitored.contains(pkg)) return true;
        String lower = pkg.toLowerCase(Locale.ROOT);
        return lower.contains("zalo")
            || lower.contains("facebook.orca")
            || lower.contains("facebook.mlite")
            || lower.contains("messenger")
            || lower.contains("vcb")
            || lower.contains("mbmobile")
            || lower.contains("techcombank")
            || lower.contains("momo")
            || lower.contains("bidv")
            || lower.contains("acb")
            || lower.contains("tpb")
            || lower.contains("vietinbank")
            || lower.equals("com.android.mms");
    }

    private void purgeExpiredDedupeEntries(long now) {
        Iterator> it = recentMessageCache.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, Long> entry = it.next();
            if (entry.getValue() == null || (now - entry.getValue()) >= DEDUPE_WINDOW_MS) {
                it.remove();
            }
        }
    }

    private static class ExtractedContent {
        String sender;
        String message;
        boolean hasConcreteMessage;
    }

    private ExtractedContent extractNotificationContent(Notification notification) {
        ExtractedContent out = new ExtractedContent();
        out.sender = "Thông báo";
        out.message = "";
        out.hasConcreteMessage = false;

        Bundle extras = notification.extras;
        if (extras == null) {
            if (notification.tickerText != null && !notification.tickerText.toString().trim().isEmpty()) {
                out.message = notification.tickerText.toString().trim();
                out.hasConcreteMessage = true;
            }
            return out;
        }

        CharSequence titleSeq = extras.getCharSequence(Notification.EXTRA_TITLE);
        if (titleSeq == null) {
            titleSeq = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE);
        }
        if (titleSeq != null && !titleSeq.toString().trim().isEmpty()) {
            out.sender = titleSeq.toString().trim();
        }

        // 1. Check MessagingStyle messages (Messenger & Zalo use this for multi-message threads)
        try {
            Parcelable[] messages = extras.getParcelableArray(Notification.EXTRA_MESSAGES);
            if (messages != null && messages.length > 0) {
                for (int i = messages.length - 1; i >= 0; i--) {
                    if (messages[i] instanceof Bundle) {
                        Bundle msgBundle = (Bundle) messages[i];
                        CharSequence msgText = msgBundle.getCharSequence("text");
                        if (msgText != null && !msgText.toString().trim().isEmpty()) {
                            out.message = msgText.toString().trim();
                            out.hasConcreteMessage = true;
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                                Person person = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                                    ? msgBundle.getParcelable("sender_person", Person.class)
                                    : msgBundle.getParcelable("sender_person");
                                if (person != null && person.getName() != null && !person.getName().toString().trim().isEmpty()) {
                                    out.sender = person.getName().toString().trim();
                                }
                            }
                            if ("Thông báo".equals(out.sender)) {
                                CharSequence senderSeq = msgBundle.getCharSequence("sender");
                                if (senderSeq != null && !senderSeq.toString().trim().isEmpty()) {
                                    out.sender = senderSeq.toString().trim();
                                }
                            }
                            break;
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }

        // 2. Fallback to EXTRA_BIG_TEXT / EXTRA_TEXT / EXTRA_TEXT_LINES / EXTRA_SUB_TEXT / tickerText
        if (out.message.isEmpty()) {
            CharSequence bigTextSeq = extras.getCharSequence(Notification.EXTRA_BIG_TEXT);
            CharSequence textSeq = extras.getCharSequence(Notification.EXTRA_TEXT);
            CharSequence[] textLines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
            CharSequence subSeq = extras.getCharSequence(Notification.EXTRA_SUB_TEXT);

            if (textLines != null && textLines.length > 0) {
                for (int i = textLines.length - 1; i >= 0; i--) {
                    if (textLines[i] != null && !textLines[i].toString().trim().isEmpty()) {
                        out.message = textLines[i].toString().trim();
                        out.hasConcreteMessage = true;
                        break;
                    }
                }
            }
            if (out.message.isEmpty() && bigTextSeq != null && !bigTextSeq.toString().trim().isEmpty()) {
                out.message = bigTextSeq.toString().trim();
                out.hasConcreteMessage = true;
            } else if (out.message.isEmpty() && textSeq != null && !textSeq.toString().trim().isEmpty()) {
                out.message = textSeq.toString().trim();
                out.hasConcreteMessage = true;
            } else if (out.message.isEmpty() && subSeq != null && !subSeq.toString().trim().isEmpty()) {
                out.message = subSeq.toString().trim();
            } else if (out.message.isEmpty() && notification.tickerText != null && !notification.tickerText.toString().trim().isEmpty()) {
                out.message = notification.tickerText.toString().trim();
                out.hasConcreteMessage = true;
            }
        }

        return out;
    }

    private void recordRecentNotification(
        String uniqueKey,
        int notifId,
        long postTime,
        String pkg,
        String appName,
        String sender,
        String message,
        String logLine,
        String spokenText
    ) {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String existing = prefs.getString(KEY_RECENT_NOTIF_JSON, "[]");
            JSONArray arr = new JSONArray(existing);
            JSONArray next = new JSONArray();

            JSONObject item = new JSONObject();
            item.put("uniqueKey", uniqueKey);
            item.put("notifId", notifId);
            item.put("postTime", postTime);
            item.put("packageName", pkg);
            item.put("appName", appName);
            item.put("sender", sender);
            item.put("message", message);
            item.put("logLine", logLine);
            item.put("timestamp", postTime > 0 ? postTime : System.currentTimeMillis());
            next.put(item);

            for (int i = 0; i < arr.length() && next.length() < MAX_STORED_RECENT; i++) {
                JSONObject prev = arr.optJSONObject(i);
                if (prev != null && !uniqueKey.equals(prev.optString("uniqueKey"))) {
                    next.put(prev);
                }
            }

            prefs.edit()
                .putString(KEY_LAST_NOTIFICATION_SPOKEN, spokenText)
                .putString(KEY_RECENT_NOTIF_JSON, next.toString())
                .apply();
        } catch (Exception ignored) {
        }
    }

    public static List<JSONObject> getStoredRecentNotifications(Context context) {
        List<JSONObject> list = new ArrayList<>();
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(KEY_RECENT_NOTIF_JSON, "[]");
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj != null) list.add(obj);
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null || sbn.getNotification() == null) return;
        String pkg = sbn.getPackageName();
        if (pkg == null || pkg.equals(getPackageName())) return;

        Notification notification = sbn.getNotification();
        // Skip persistent ongoing foreground service / active call bars
        if ((notification.flags & Notification.FLAG_ONGOING_EVENT) != 0) return;
        if ((notification.flags & Notification.FLAG_FOREGROUND_SERVICE) != 0) return;

        ExtractedContent content = extractNotificationContent(notification);
        String message = content.message;
        String sender = content.sender;
        if (message.isEmpty()) return;

        // Skip bare group summary headers (e.g. "2 tin nhắn mới") unless it carries concrete message content
        if ((notification.flags & Notification.FLAG_GROUP_SUMMARY) != 0 && !content.hasConcreteMessage) {
            return;
        }

        Set<String> monitored = loadMonitoredPackages();
        Set<String> disabled = loadDisabledPackages();
        if (!isPackageMonitored(pkg, monitored, disabled)) return;

        long now = System.currentTimeMillis();
        int notifId = sbn.getId();
        long postTime = sbn.getPostTime() > 0 ? sbn.getPostTime() : now;

        // Purge expired entries >= 3 seconds before checking dedupe
        purgeExpiredDedupeEntries(now);

        // Deduplicate ONLY within 3 seconds for the SAME notification id + SAME text
        String dedupeKey = notifId + "|" + message;
        Long prevTs = recentMessageCache.get(dedupeKey);
        if (prevTs != null && (now - prevTs) < DEDUPE_WINDOW_MS) {
            return;
        }
        recentMessageCache.put(dedupeKey, now);
        if (mainHandler != null) {
            mainHandler.postDelayed(() -> recentMessageCache.remove(dedupeKey, now), DEDUPE_WINDOW_MS);
        }

        // Keep foreground service alive so NotificationListenerService is never killed
        ensureForegroundServiceAlive(this);

        // Every notification MUST have its own unique key = packageName + id + postTime + text
        String uniqueKey = pkg + "|" + notifId + "|" + postTime + "|" + message;

        String appName = pkg;
        try {
            PackageManager pm = getPackageManager();
            appName = pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString();
        } catch (Exception ignored) {
        }

        String displayContent = (!sender.isEmpty() && !"Thông báo".equals(sender) && !sender.equals(appName))
            ? (sender + ": " + message)
            : message;
        String timeStr = new SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(new Date(postTime));
        String logLine = "Đã nhận thông báo: " + appName + " - " + displayContent + " - " + timeStr;
        Log.i(TAG, logLine);

        String spoken = "Thông báo từ " + appName + ". " + sender + ": " + message;
        recordRecentNotification(uniqueKey, notifId, postTime, pkg, appName, sender, message, logLine, spoken);

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        boolean ttsEnabled = prefs.getBoolean(KEY_TTS_ENABLED, true);

        // Emit to WebView/JS whether app is foreground, background, or locked
        ViLuongBridgePlugin.emitNotificationEvent(
            uniqueKey,
            notifId,
            postTime,
            pkg,
            appName,
            sender,
            message,
            logLine,
            ttsEnabled
        );

        // Read aloud via native Android TTS + Queue<String> whether app is open, background, or screen off!
        if (ttsEnabled) {
            // If 10x test batch was active, interrupt it so real notification reads right away;
            // otherwise push into Queue<String> so unfinished real messages are queued and never skipped!
            enqueueNotificationSpeech(this, spoken, isReplayBatchActive);
        }
    }

    @Override
    public void onDestroy() {
        listenerConnected = false;
        activeInstance = null;
        clearWatchdog();
        activeUtteranceId = null;
        isSpeaking = false;
        if (tts != null) {
            try {
                tts.stop();
                tts.shutdown();
            } catch (Exception ignored) {
            }
            tts = null;
        }
        releaseSpeechWakeLock();
        super.onDestroy();
    }
}
