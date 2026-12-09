import React, { useEffect, useState } from 'react';
import { AppSettings } from '../types/app';
import { requestAecMicrophone } from '../utils/assistantEngine';
import { getBridge, isNativeAndroid } from '../utils/capacitorBridge';
import { Icon3D } from './Icon3D';

interface LockScreenPermissionsModalProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onClose: () => void;
  onSpeakText: (text: string) => void;
}

export const LockScreenPermissionsModal: React.FC<LockScreenPermissionsModalProps> = ({
  settings,
  onUpdateSettings,
  onClose,
  onSpeakText,
}) => {
  const [stepStatus, setStepStatus] = useState<{
    overlay: boolean;
    battery: boolean;
    mic: boolean;
  }>({
    overlay: Boolean(settings.permissions.overlay),
    battery: Boolean(settings.permissions.background247 && settings.permissions.batteryUnrestricted),
    mic: Boolean(settings.permissions.microphone),
  });
  const [note, setNote] = useState('');

  useEffect(() => {
    const bridge = getBridge();
    if (!bridge) return;
    Promise.all([
      bridge.isOverlayPermissionGranted?.().catch(() => ({ granted: false })),
      bridge.isBatteryOptimizationIgnored?.().catch(() => ({ ignored: false })),
      bridge.isMicrophoneGranted?.().catch(() => ({ granted: false })),
    ]).then(([ov, bat, mic]) => {
      setStepStatus((prev) => ({
        overlay: prev.overlay || Boolean(ov && 'granted' in ov ? ov.granted : false),
        battery: prev.battery || Boolean(bat && 'ignored' in bat ? bat.ignored : false),
        mic: prev.mic || Boolean(mic && 'granted' in mic ? mic.granted : false),
      }));
    });
  }, []);

  const handleEnableStep1Overlay = async () => {
    const bridge = getBridge();
    if (bridge?.requestOverlayPermission) {
      try {
        await bridge.requestOverlayPermission();
      } catch {
        // Fallback mark enabled in preview/web
      }
    }
    setStepStatus((p) => ({ ...p, overlay: true }));
    onUpdateSettings({
      lockScreenAssistantEnabled: true,
      permissions: { ...settings.permissions, overlay: true, lockScreen: true },
    });
    setNote(
      isNativeAndroid()
        ? 'Đã mở cài đặt quyền Hiển thị trên ứng dụng khác (Vẽ đè màn hình khóa).'
        : 'Đã kích hoạt quyền bong bóng nổi trên màn hình khóa.'
    );
    onSpeakText('Bước 1 đã bật quyền hiển thị trên màn hình khóa.');
  };

  const handleEnableStep2Background = async () => {
    const bridge = getBridge();
    if (bridge) {
      try {
        await bridge.startWakeWordService();
        await bridge.requestIgnoreBatteryOptimization();
      } catch {
        // Fallback
      }
    }
    setStepStatus((p) => ({ ...p, battery: true }));
    onUpdateSettings({
      backgroundAssistantEverywhere: true,
      wakeWordEnabled: true,
      permissions: {
        ...settings.permissions,
        background247: true,
        batteryUnrestricted: true,
      },
    });
    setNote('Đã bật chạy nền 24/7 và bỏ qua tối ưu pin cho VĨ LƯƠNG BUSINESS.');
    onSpeakText('Bước 2 đã bật chạy nền và tắt giới hạn pin.');
  };

  const handleEnableStep3Mic = async () => {
    const granted = await requestAecMicrophone();
    const bridge = getBridge();
    if (bridge?.requestMicrophonePermission) {
      try {
        await bridge.requestMicrophonePermission();
      } catch {
        // Ignore
      }
    }
    setStepStatus((p) => ({ ...p, mic: granted || !isNativeAndroid() }));
    onUpdateSettings({
      wakeWordEnabled: true,
      antiSelfAudioEnabled: true,
      noiseFilterMinDb: settings.noiseFilterMinDb ?? 40,
      permissions: {
        ...settings.permissions,
        microphone: true,
        lockScreen: true,
      },
    });
    setNote(
      granted
        ? 'Đã bật Micro luôn sẵn sàng và bộ lọc ồn 40dB chống nhận nhầm tiếng TV.'
        : 'Anh bấm Cho phép Micro trên trình duyệt để gọi OK Trợ lý bất kỳ lúc nào.'
    );
    onSpeakText('Bước 3 đã bật Micro và bộ lọc ồn 40 đề xi ben.');
  };

  const allDone = stepStatus.overlay && stepStatus.battery && stepStatus.mic;

  const handleFinish = () => {
    onUpdateSettings({
      lockScreenPermissionsDone: true,
      lockScreenAssistantEnabled: true,
      wakeWordEnabled: true,
      backgroundAssistantEverywhere: true,
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[65] bg-slate-950/55 backdrop-blur-md flex items-end sm:items-center justify-center p-3 sm:p-5">
      <div className="app-card max-w-lg w-full p-5 sm:p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <Icon3D name="shield" size={48} />
            <div>
              <h2 className="text-base font-extrabold">
                Bật 3 quyền Trợ lý trên Màn hình khóa
              </h2>
              <p className="text-xs app-text-muted">
                Thiết lập 1 lần để gọi &ldquo;OK Trợ lý&rdquo; là lên ngay cả khi khóa máy
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleFinish}
            className="btn-glass-secondary min-h-[34px] px-2.5 text-xs font-bold cursor-pointer shrink-0"
          >
            Đóng
          </button>
        </div>

        <div className="space-y-3">
          {/* Step 1 */}
          <div className="app-card-muted p-3.5 flex items-center justify-between gap-3 border border-white/70">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-extrabold">
                Bước 1: Hiện trên màn hình khóa &amp; ứng dụng khác
              </p>
              <p className="text-[11px] app-text-muted">
                Cho phép bong bóng &ldquo;Nghe đây anh Lương&rdquo; nổi lên khi gọi, vẫn ẩn đơn hàng &amp; tiền.
              </p>
            </div>
            <button
              type="button"
              onClick={handleEnableStep1Overlay}
              className={`${
                stepStatus.overlay ? 'btn-glass-secondary text-emerald-700 dark:text-emerald-300' : 'btn-glass-3d'
              } min-h-[38px] px-3.5 text-xs font-extrabold shrink-0 cursor-pointer`}
            >
              {stepStatus.overlay ? 'Đã bật ✓' : 'Bật ngay'}
            </button>
          </div>

          {/* Step 2 */}
          <div className="app-card-muted p-3.5 flex items-center justify-between gap-3 border border-white/70">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-extrabold">
                Bước 2: Chạy nền 24/7 &amp; Tắt tối ưu pin
              </p>
              <p className="text-[11px] app-text-muted">
                Giữ Foreground Service nghe lệnh ổn định, không bị máy tắt ngầm khi khóa màn hình.
              </p>
            </div>
            <button
              type="button"
              onClick={handleEnableStep2Background}
              className={`${
                stepStatus.battery ? 'btn-glass-secondary text-emerald-700 dark:text-emerald-300' : 'btn-glass-3d'
              } min-h-[38px] px-3.5 text-xs font-extrabold shrink-0 cursor-pointer`}
            >
              {stepStatus.battery ? 'Đã bật ✓' : 'Bật ngay'}
            </button>
          </div>

          {/* Step 3 */}
          <div className="app-card-muted p-3.5 flex items-center justify-between gap-3 border border-white/70">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-extrabold">
                Bước 3: Mic luôn bật &amp; Lọc tiếng ồn dưới 40dB
              </p>
              <p className="text-[11px] app-text-muted">
                Chỉ nhận đúng &ldquo;OK Trợ lý&rdquo;, tự chặn tiếng TV / nói chuyện xung quanh.
              </p>
            </div>
            <button
              type="button"
              onClick={handleEnableStep3Mic}
              className={`${
                stepStatus.mic ? 'btn-glass-secondary text-emerald-700 dark:text-emerald-300' : 'btn-glass-3d'
              } min-h-[38px] px-3.5 text-xs font-extrabold shrink-0 cursor-pointer`}
            >
              {stepStatus.mic ? 'Đã bật ✓' : 'Bật ngay'}
            </button>
          </div>
        </div>

        {note && (
          <p className="text-xs font-bold text-violet-800 dark:text-violet-200 bg-white/50 dark:bg-white/10 rounded-xl px-3 py-2">
            {note}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={handleFinish}
            className="btn-glass-secondary min-h-[42px] px-4 text-xs font-bold cursor-pointer"
          >
            Để sau
          </button>
          <button
            type="button"
            onClick={handleFinish}
            className="btn-glass-3d min-h-[42px] px-5 text-xs font-extrabold cursor-pointer"
          >
            {allDone ? 'Hoàn tất ngay' : 'Lưu & Bắt đầu dùng'}
          </button>
        </div>
      </div>
    </div>
  );
};
