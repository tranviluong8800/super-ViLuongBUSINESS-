package com.viluong.ai.business;

import android.Manifest;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    public static final String EXTRA_LOCK_SCREEN_WAKE = "vl_lock_screen_wake";
    public static final String EXTRA_WAKE_WORD_DETECTED = "vl_wake_word_detected";
    public static final String EXTRA_WAKE_REMAINDER = "vl_wake_remainder";

    public void setLockScreenOverlayActive(boolean active) {
        runOnUiThread(() -> {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    setShowWhenLocked(active);
                    setTurnScreenOn(active);
                } else {
                    if (active) {
                        getWindow().addFlags(
                            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                                | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                        );
                    } else {
                        getWindow().clearFlags(
                            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                                | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                        );
                    }
                }
            } catch (Exception ignored) {
            }
        });
    }

    private void configureRealSystemBars() {
        try {
            Window window = getWindow();
            if (window == null) return;
            WindowCompat.setDecorFitsSystemWindows(window, false);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
                window.setStatusBarColor(Color.parseColor("#FFFFFF"));
                window.setNavigationBarColor(Color.parseColor("#FFFFFF"));
            }
            View decorView = window.getDecorView();
            decorView.setBackgroundColor(Color.WHITE);
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
            if (controller != null) {
                controller.setAppearanceLightStatusBars(true);
                controller.setAppearanceLightNavigationBars(true);
            }
            View contentView = findViewById(android.R.id.content);
            if (contentView != null) {
                contentView.setBackgroundColor(Color.WHITE);
                ViewCompat.setOnApplyWindowInsetsListener(contentView, (view, windowInsets) -> {
                    Insets sysInsets = windowInsets.getInsets(
                        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                    );
                    Insets imeInsets = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                    int bottom = Math.max(sysInsets.bottom, imeInsets.bottom);
                    view.setPadding(sysInsets.left, sysInsets.top, sysInsets.right, bottom);
                    return WindowInsetsCompat.CONSUMED;
                });
                ViewCompat.requestApplyInsets(contentView);
            }
        } catch (Exception ignored) {
        }
    }

    private void handleWakeIntent(Intent intent) {
        try {
            if (intent != null && intent.getBooleanExtra(EXTRA_LOCK_SCREEN_WAKE, false)) {
                KeyguardManager km = (KeyguardManager) getSystemService(KEYGUARD_SERVICE);
                boolean isLocked = km != null && km.isKeyguardLocked();
                boolean wakeDetected = intent.getBooleanExtra(EXTRA_WAKE_WORD_DETECTED, false);
                String wakeRemainder = intent.getStringExtra(EXTRA_WAKE_REMAINDER);
                setLockScreenOverlayActive(isLocked);
                ViLuongBridgePlugin.emitLockScreenWakeEvent(isLocked, wakeDetected, wakeRemainder);
            } else {
                setLockScreenOverlayActive(false);
            }
        } catch (Exception ignored) {
        }
    }

    private void startForegroundServiceOnlyIfMicGranted() {
        try {
            boolean hasMic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
            if (!hasMic) {
                return;
            }
            Intent serviceIntent = new Intent(this, AiForegroundService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(serviceIntent);
            } else {
                startService(serviceIntent);
            }
        } catch (Exception ignored) {
            // Avoid ForegroundServiceStartNotAllowedException / SecurityException crash on first install or strict OEM ROMs
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        try {
            registerPlugin(ViLuongBridgePlugin.class);
        } catch (Exception ignored) {
        }
        super.onCreate(savedInstanceState);
        configureRealSystemBars();
        setLockScreenOverlayActive(false);
        handleWakeIntent(getIntent());
    }

    @Override
    public void onResume() {
        super.onResume();
        ViLuongBridgePlugin.setAppInForeground(true);
        try {
            NotificationReaderService.ensureRebindIfPermitted(this);
        } catch (Exception ignored) {
        }
        startForegroundServiceOnlyIfMicGranted();
    }

    @Override
    public void onPause() {
        ViLuongBridgePlugin.setAppInForeground(false);
        super.onPause();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleWakeIntent(intent);
    }
}
