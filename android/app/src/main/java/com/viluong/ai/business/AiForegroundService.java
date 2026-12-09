package com.viluong.ai.business;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Locale;

public class AiForegroundService extends Service {
    private static final String CHANNEL_ID = "viluong_ai_247";
    public static final String EXTRA_FROM_BOOT = "vl_from_boot";
    public static final String ACTION_SHOW_BUBBLE = "com.viluong.ai.business.ACTION_SHOW_BUBBLE";
    public static final String ACTION_HIDE_BUBBLE = "com.viluong.ai.business.ACTION_HIDE_BUBBLE";
    public static final String ACTION_KEEP_NOTIF_ALIVE = "com.viluong.ai.business.ACTION_KEEP_NOTIF_ALIVE";

    public static volatile boolean lockScreenAssistantEnabled = true;
    public static volatile int sensitivityBoostPercent = 0;
    public static volatile int minNoiseDb = 40;
    private static volatile boolean wakeListenerPaused = false;
    private static volatile AiForegroundService activeService;
    private boolean notifKeepAliveScheduled = false;

    private PowerManager.WakeLock wakeLock;
    private Handler mainHandler;
    private volatile boolean monitoringAudio = false;
    private volatile boolean wakeCheckInProgress = false;
    private Thread audioMonitorThread;
    private SpeechRecognizer wakeSpeechRecognizer;

    private WindowManager windowManager;
    private FrameLayout overlayBubbleView;
    private WindowManager.LayoutParams overlayParams;

    public static void setWakeListenerPaused(boolean paused) {
        wakeListenerPaused = paused;
        AiForegroundService svc = activeService;
        if (paused && svc != null) {
            svc.cancelActiveWakeSpeechRecognizer();
        }
    }

    public static void showOverlayBubble(Context context) {
        AiForegroundService svc = activeService;
        if (svc != null) {
            svc.showNativeOverlayBubble();
            return;
        }
        try {
            Intent intent = new Intent(context, AiForegroundService.class);
            intent.setAction(ACTION_SHOW_BUBBLE);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
        } catch (Exception ignored) {
        }
    }

    public static void hideOverlayBubble(Context context) {
        AiForegroundService svc = activeService;
        if (svc != null) {
            svc.hideNativeOverlayBubble();
        }
        wakeListenerPaused = false;
    }

    public static boolean isOverlayBubbleVisible() {
        AiForegroundService svc = activeService;
        return svc != null && svc.overlayBubbleView != null;
    }

    /**
     * Normalizes lowercase + collapsed whitespace and checks strictly for "ok trợ lý"
     * (exact "ok trợ lý" or starts with "ok trợ lý "), rejecting "ok trợ lý ơi".
     */
    public static boolean isExactWakeWord(String transcript) {
        if (transcript == null) return false;
        String norm = transcript
            .toLowerCase(Locale.ROOT)
            .replaceAll("[,.!?;:]+", " ")
            .replaceAll("\\s+", " ")
            .trim();
        if (norm.isEmpty()) return false;

        String noAccent = stripAccentsLower(transcript)
            .replaceAll("[,.!?;:]+", " ")
            .replaceAll("\\s+", " ")
            .trim();

        if (noAccent.equals("ok tro ly oi") || noAccent.startsWith("ok tro ly oi ")) {
            return false;
        }

        return norm.equals("ok trợ lý")
            || norm.startsWith("ok trợ lý ")
            || noAccent.equals("ok tro ly")
            || noAccent.startsWith("ok tro ly ");
    }

    public static String extractAfterWakeWord(String transcript) {
        if (transcript == null) return "";
        return transcript
            .replaceFirst("(?i)^\\s*ok\\s+(?:trợ\\s+lý|tro\\s+ly)(?:[,\\.\\s!?;:]+|$)", "")
            .trim();
    }

    public static boolean isEndConversationCommand(String transcript) {
        if (transcript == null) return false;
        String clean = stripAccentsLower(transcript)
            .replaceAll("[,.!?;:]+", " ")
            .replaceAll("\\s+", " ")
            .trim();
        if (clean.isEmpty()) return false;
        return clean.equals("ket thuc")
            || clean.equals("ket thuc cuoc tro chuyen")
            || clean.equals("dong")
            || clean.equals("dong tro ly")
            || clean.equals("dong bong bong")
            || clean.equals("tat")
            || clean.equals("tat tro ly")
            || clean.equals("tam biet")
            || clean.equals("huy")
            || clean.equals("thoi")
            || clean.equals("xong roi")
            || clean.equals("ngung")
            || clean.equals("dung lai")
            || clean.startsWith("ket thuc ")
            || clean.startsWith("tat tro ly ")
            || clean.startsWith("dong tro ly ");
    }

    private static String stripAccentsLower(String input) {
        String normalized = Normalizer.normalize(input, Normalizer.Form.NFD);
        return normalized
            .replaceAll("[\\p{InCombiningDiacriticalMarks}]", "")
            .replace('đ', 'd')
            .replace('Đ', 'D')
            .toLowerCase(Locale.ROOT)
            .trim();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeService = this;
        mainHandler = new Handler(Looper.getMainLooper());
        try {
            windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        } catch (Exception ignored) {
        }
        try {
            createNotificationChannel();
        } catch (Exception ignored) {
        }
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ViLuongAI::KeepAliveWakeLock");
                wakeLock.acquire(12 * 60 * 60 * 1000L);
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            Intent openIntent = new Intent(this, MainActivity.class);
            openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pendingIntent = PendingIntent.getActivity(
                this,
                100,
                openIntent,
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                    ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                    : PendingIntent.FLAG_UPDATE_CURRENT
            );

            Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

            Notification notification = builder
                .setContentTitle("VĨ LƯƠNG BUSINESS")
                .setContentText("Đang chờ lệnh \"OK Trợ lý\" (Lọc ồn >= " + minNoiseDb + "dB)")
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentIntent(pendingIntent)
                .setOngoing(true)
                .build();

            boolean fromBoot = intent != null && intent.getBooleanExtra(EXTRA_FROM_BOOT, false);
            String action = intent != null ? intent.getAction() : null;
            boolean hasMic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
            boolean canUseMicFgs = !fromBoot
                && !ACTION_KEEP_NOTIF_ALIVE.equals(action)
                && hasMic
                && (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || ViLuongBridgePlugin.isAppInForeground());

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    int fgsType = canUseMicFgs
                        ? (ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK | ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
                        : ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
                    startForeground(1001, notification, fgsType);
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    int fgsType = hasMic
                        ? (ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK | ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
                        : ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
                    startForeground(1001, notification, fgsType);
                } else {
                    startForeground(1001, notification);
                }
            } catch (Exception ignored) {
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        startForeground(1001, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                    } else {
                        startForeground(1001, notification);
                    }
                } catch (Exception ignored2) {
                    // Keep app alive safely on strict OEM ROMs
                }
            }

            if (ACTION_SHOW_BUBBLE.equals(action)) {
                showNativeOverlayBubble();
            } else if (ACTION_HIDE_BUBBLE.equals(action)) {
                hideNativeOverlayBubble();
            }

            NotificationReaderService.ensureRebindIfPermitted(this);
            scheduleNotificationListenerKeepAlive();
            startLowPowerNoiseGateLoop();
        } catch (Exception ignored) {
        }
        return START_STICKY;
    }

    private void scheduleNotificationListenerKeepAlive() {
        if (notifKeepAliveScheduled || mainHandler == null) return;
        notifKeepAliveScheduled = true;
        Runnable keepAliveTick = new Runnable() {
            @Override
            public void run() {
                if (activeService == null) {
                    notifKeepAliveScheduled = false;
                    return;
                }
                NotificationReaderService.ensureRebindIfPermitted(AiForegroundService.this);
                if (mainHandler != null) {
                    mainHandler.postDelayed(this, 30000L);
                }
            }
        };
        mainHandler.postDelayed(keepAliveTick, 30000L);
    }

    private boolean isDeviceLocked() {
        KeyguardManager km = (KeyguardManager) getSystemService(KEYGUARD_SERVICE);
        return km != null && km.isKeyguardLocked();
    }

    private void startLowPowerNoiseGateLoop() {
        if (monitoringAudio) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        monitoringAudio = true;
        audioMonitorThread = new Thread(() -> {
            int sampleRate = 16000;
            int minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            );
            if (minBuf <= 0) {
                monitoringAudio = false;
                return;
            }

            while (monitoringAudio) {
                boolean locked = isDeviceLocked();
                boolean shouldYieldMic = wakeListenerPaused
                    || wakeCheckInProgress
                    || overlayBubbleView != null
                    || (!locked && ViLuongBridgePlugin.isAppInForeground())
                    || !lockScreenAssistantEnabled;

                if (shouldYieldMic) {
                    try {
                        Thread.sleep(320);
                    } catch (InterruptedException ignored) {
                        break;
                    }
                    continue;
                }

                AudioRecord recorder = null;
                boolean triggeredVoiceGate = false;
                try {
                    recorder = new AudioRecord(
                        MediaRecorder.AudioSource.VOICE_RECOGNITION,
                        sampleRate,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        minBuf
                    );
                    if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
                        Thread.sleep(600);
                        continue;
                    }
                    recorder.startRecording();
                    short[] buf = new short[Math.min(2048, minBuf)];
                    while (monitoringAudio) {
                        boolean currentLocked = isDeviceLocked();
                        if (wakeListenerPaused
                            || wakeCheckInProgress
                            || overlayBubbleView != null
                            || (!currentLocked && ViLuongBridgePlugin.isAppInForeground())
                            || !lockScreenAssistantEnabled) {
                            break;
                        }
                        int read = recorder.read(buf, 0, buf.length);
                        if (read > 0) {
                            double sumSq = 0;
                            for (int i = 0; i < read; i++) {
                                sumSq += buf[i] * buf[i];
                            }
                            double rms = Math.sqrt(sumSq / read);
                            double db = rms > 1 ? 20.0 * Math.log10(rms) : 0;
                            double effectiveThreshold = Math.max(24.0, minNoiseDb - (sensitivityBoostPercent * 0.25));
                            if (db >= effectiveThreshold) {
                                ViLuongBridgePlugin.emitAmbientDbLevel(db, currentLocked);
                                triggeredVoiceGate = true;
                                break;
                            }
                        }
                        Thread.sleep(160);
                    }
                } catch (Exception ignored) {
                    try {
                        Thread.sleep(500);
                    } catch (InterruptedException ignored2) {
                        break;
                    }
                } finally {
                    if (recorder != null) {
                        try {
                            recorder.stop();
                        } catch (Exception ignored) {
                        }
                        try {
                            recorder.release();
                        } catch (Exception ignored) {
                        }
                    }
                }

                // Release AudioRecord BEFORE invoking native SpeechRecognizer for "ok trợ lý"
                if (triggeredVoiceGate && monitoringAudio) {
                    runWakeWordRecognitionWindow();
                    while (monitoringAudio && wakeCheckInProgress) {
                        try {
                            Thread.sleep(150);
                        } catch (InterruptedException ignored) {
                            break;
                        }
                    }
                }
            }
        });
        audioMonitorThread.setDaemon(true);
        audioMonitorThread.start();
    }

    private void runWakeWordRecognitionWindow() {
        if (wakeCheckInProgress || wakeListenerPaused || !lockScreenAssistantEnabled) return;
        wakeCheckInProgress = true;

        mainHandler.post(() -> {
            if (!monitoringAudio || wakeListenerPaused || !SpeechRecognizer.isRecognitionAvailable(this)) {
                wakeCheckInProgress = false;
                return;
            }

            final boolean[] finished = new boolean[]{false};
            final Runnable timeoutRunnable = () -> {
                if (!finished[0]) {
                    finished[0] = true;
                    destroyWakeSpeechRecognizerOnMain();
                    wakeCheckInProgress = false;
                }
            };

            try {
                destroyWakeSpeechRecognizerOnMain();
                wakeSpeechRecognizer = SpeechRecognizer.createSpeechRecognizer(this);
                wakeSpeechRecognizer.setRecognitionListener(new RecognitionListener() {
                    private void checkCandidate(String text, boolean isFinal) {
                        if (finished[0] || text == null || text.trim().isEmpty()) return;
                        if (isExactWakeWord(text)) {
                            String remainder = extractAfterWakeWord(text);
                            if (isEndConversationCommand(remainder)) {
                                return;
                            }
                            finished[0] = true;
                            mainHandler.removeCallbacks(timeoutRunnable);
                            destroyWakeSpeechRecognizerOnMain();
                            wakeCheckInProgress = false;
                            onNativeWakeWordConfirmed(remainder);
                        } else if (isFinal) {
                            finished[0] = true;
                            mainHandler.removeCallbacks(timeoutRunnable);
                            destroyWakeSpeechRecognizerOnMain();
                            wakeCheckInProgress = false;
                        }
                    }

                    @Override
                    public void onReadyForSpeech(Bundle params) {}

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
                        if (!finished[0]) {
                            finished[0] = true;
                            mainHandler.removeCallbacks(timeoutRunnable);
                            destroyWakeSpeechRecognizerOnMain();
                            wakeCheckInProgress = false;
                        }
                    }

                    @Override
                    public void onResults(Bundle results) {
                        ArrayList<String> matches = results != null
                            ? results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            : null;
                        String text = (matches != null && !matches.isEmpty()) ? matches.get(0) : "";
                        checkCandidate(text, true);
                    }

                    @Override
                    public void onPartialResults(Bundle partialResults) {
                        ArrayList<String> matches = partialResults != null
                            ? partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            : null;
                        if (matches != null && !matches.isEmpty()) {
                            checkCandidate(matches.get(0), false);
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
                wakeSpeechRecognizer.startListening(recIntent);
                mainHandler.postDelayed(timeoutRunnable, 5500);
            } catch (Exception ignored) {
                mainHandler.removeCallbacks(timeoutRunnable);
                destroyWakeSpeechRecognizerOnMain();
                wakeCheckInProgress = false;
            }
        });
    }

    private void cancelActiveWakeSpeechRecognizer() {
        wakeCheckInProgress = false;
        if (mainHandler != null) {
            mainHandler.post(this::destroyWakeSpeechRecognizerOnMain);
        }
    }

    private void destroyWakeSpeechRecognizerOnMain() {
        if (wakeSpeechRecognizer != null) {
            try {
                wakeSpeechRecognizer.cancel();
            } catch (Exception ignored) {
            }
            try {
                wakeSpeechRecognizer.destroy();
            } catch (Exception ignored) {
            }
            wakeSpeechRecognizer = null;
        }
    }

    @SuppressWarnings("deprecation")
    private void onNativeWakeWordConfirmed(String remainder) {
        wakeListenerPaused = true;
        boolean locked = isDeviceLocked();

        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && !pm.isInteractive()) {
                PowerManager.WakeLock screenWake = pm.newWakeLock(
                    PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                    "ViLuongAI::LockScreenWake"
                );
                screenWake.acquire(4500L);
            }
        } catch (Exception ignored) {
        }

        showNativeOverlayBubble();
        launchAssistantActivityForWake(locked, remainder);
    }

    private void launchAssistantActivityForWake(boolean locked, String remainder) {
        try {
            Intent wakeIntent = new Intent(this, MainActivity.class);
            wakeIntent.putExtra(MainActivity.EXTRA_LOCK_SCREEN_WAKE, true);
            wakeIntent.putExtra(MainActivity.EXTRA_WAKE_WORD_DETECTED, true);
            if (remainder != null && !remainder.isEmpty()) {
                wakeIntent.putExtra(MainActivity.EXTRA_WAKE_REMAINDER, remainder);
            }
            wakeIntent.addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_ACTIVITY_SINGLE_TOP
                    | Intent.FLAG_ACTIVITY_CLEAR_TOP
            );
            startActivity(wakeIntent);
        } catch (Exception ignored) {
        }
        ViLuongBridgePlugin.emitLockScreenWakeEvent(locked, true, remainder);
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value,
            getResources().getDisplayMetrics()
        ));
    }

    @SuppressLint("ClickableViewAccessibility")
    private void showNativeOverlayBubble() {
        if (mainHandler == null) return;
        mainHandler.post(() -> {
            if (windowManager == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
                return;
            }
            if (overlayBubbleView != null) {
                return;
            }

            int size = dp(64);
            FrameLayout container = new FrameLayout(this);

            GradientDrawable circleBg = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[]{Color.parseColor("#8B5CF6"), Color.parseColor("#6D28D9"), Color.parseColor("#0EA5E9")}
            );
            circleBg.setShape(GradientDrawable.OVAL);
            circleBg.setStroke(dp(2), Color.argb(220, 255, 255, 255));

            TextView badge = new TextView(this);
            badge.setText("OK AI");
            badge.setTextColor(Color.WHITE);
            badge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            badge.setGravity(Gravity.CENTER);
            badge.setBackground(circleBg);
            badge.setElevation(dp(8));

            FrameLayout.LayoutParams badgeParams = new FrameLayout.LayoutParams(size, size);
            container.addView(badge, badgeParams);

            int closeSize = dp(22);
            GradientDrawable closeBg = new GradientDrawable();
            closeBg.setShape(GradientDrawable.OVAL);
            closeBg.setColor(Color.parseColor("#EF4444"));
            closeBg.setStroke(dp(1), Color.WHITE);

            TextView closeBtn = new TextView(this);
            closeBtn.setText("×");
            closeBtn.setTextColor(Color.WHITE);
            closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            closeBtn.setGravity(Gravity.CENTER);
            closeBtn.setBackground(closeBg);
            closeBtn.setOnClickListener(v -> {
                hideNativeOverlayBubble();
                wakeListenerPaused = false;
                ViLuongBridgePlugin.emitLockScreenWakeEvent(false, false, "");
            });

            FrameLayout.LayoutParams closeParams = new FrameLayout.LayoutParams(closeSize, closeSize);
            closeParams.gravity = Gravity.TOP | Gravity.END;
            container.addView(closeBtn, closeParams);

            int overlayType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;

            int flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON;

            WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                size + dp(8),
                size + dp(8),
                overlayType,
                flags,
                PixelFormat.TRANSLUCENT
            );
            params.gravity = Gravity.TOP | Gravity.START;
            params.x = dp(18);
            params.y = dp(160);

            badge.setOnTouchListener(new View.OnTouchListener() {
                private int initX;
                private int initY;
                private float touchX;
                private float touchY;
                private boolean moved;

                @Override
                public boolean onTouch(View v, MotionEvent event) {
                    switch (event.getAction()) {
                        case MotionEvent.ACTION_DOWN:
                            initX = params.x;
                            initY = params.y;
                            touchX = event.getRawX();
                            touchY = event.getRawY();
                            moved = false;
                            return true;
                        case MotionEvent.ACTION_MOVE:
                            int dx = Math.round(event.getRawX() - touchX);
                            int dy = Math.round(event.getRawY() - touchY);
                            if (Math.hypot(dx, dy) > 8) {
                                moved = true;
                            }
                            params.x = initX + dx;
                            params.y = initY + dy;
                            if (overlayBubbleView != null && windowManager != null) {
                                try {
                                    windowManager.updateViewLayout(overlayBubbleView, params);
                                } catch (Exception ignored) {
                                }
                            }
                            return true;
                        case MotionEvent.ACTION_UP:
                            if (!moved) {
                                launchAssistantActivityForWake(isDeviceLocked(), "");
                            }
                            return true;
                        default:
                            return false;
                    }
                }
            });

            try {
                windowManager.addView(container, params);
                overlayBubbleView = container;
                overlayParams = params;
            } catch (Exception ignored) {
                overlayBubbleView = null;
                overlayParams = null;
            }
        });
    }

    private void hideNativeOverlayBubble() {
        if (mainHandler == null) return;
        mainHandler.post(() -> {
            if (overlayBubbleView != null && windowManager != null) {
                try {
                    if (overlayBubbleView.isAttachedToWindow()) {
                        windowManager.removeViewImmediate(overlayBubbleView);
                    }
                } catch (Exception ignored) {
                }
            }
            overlayBubbleView = null;
            overlayParams = null;
        });
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Trợ lý Vĩ Lương 24/7",
                NotificationManager.IMPORTANCE_LOW
            );
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    @Override
    public void onDestroy() {
        activeService = null;
        notifKeepAliveScheduled = false;
        monitoringAudio = false;
        wakeListenerPaused = false;
        cancelActiveWakeSpeechRecognizer();
        hideNativeOverlayBubble();
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
