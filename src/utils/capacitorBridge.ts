import { Capacitor, PluginListenerHandle, registerPlugin } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import { normalizeVNPhone } from './format';

export interface InstalledAppInfo {
  packageName: string;
  name: string;
  isSystem: boolean;
  installed: boolean;
  selected: boolean;
  category: 'social' | 'bank' | 'system' | 'business';
  iconBase64?: string;
}

export interface NativeNotificationEvent {
  uniqueKey?: string;
  notifId?: number;
  postTime?: number;
  packageName: string;
  appName: string;
  sender: string;
  message: string;
  logLine?: string;
  spokenByNative?: boolean;
}

export interface PermissionStatusesResult {
  notifications: boolean;
  notificationListener: boolean;
  postNotifications: boolean;
  microphone: boolean;
  background247: boolean;
  batteryUnrestricted: boolean;
  lockScreen: boolean;
  overlay: boolean;
  gps: boolean;
  installedApps: boolean;
  contactsAndSms: boolean;
}

export interface ViLuongBridgePlugin {
  requestNotificationAccess: () => Promise<{ granted: boolean }>;
  isNotificationAccessEnabled: () => Promise<{ enabled: boolean }>;
  requestPostNotificationsPermission: () => Promise<{ granted: boolean }>;
  requestLocationPermission: () => Promise<{ granted: boolean }>;
  requestContactsAndSmsPermissions: () => Promise<{ granted: boolean }>;
  getPermissionStatuses: () => Promise<PermissionStatusesResult>;
  requestOverlayPermission: () => Promise<{ granted: boolean }>;
  isOverlayPermissionGranted: () => Promise<{ granted: boolean }>;
  isBatteryOptimizationIgnored: () => Promise<{ ignored: boolean }>;
  isMicrophoneGranted: () => Promise<{ granted: boolean }>;
  requestMicrophonePermission: () => Promise<{ granted: boolean }>;
  setMonitoredPackages: (options: { packages: string[] }) => Promise<{ ok: boolean; count: number }>;
  getInstalledApps: () => Promise<{ apps: InstalledAppInfo[] }>;
  requestIgnoreBatteryOptimization: () => Promise<{ requested: boolean }>;
  isDeviceLocked: () => Promise<{ locked: boolean }>;
  requestBiometricUnlockForOrders: () => Promise<{ unlocked: boolean }>;
  setLockScreenAssistantConfig: (options: {
    enabled: boolean;
    sensitivityBoost?: number;
    minNoiseDb?: number;
  }) => Promise<{ ok: boolean }>;
  showLockScreenOverlay: (options: { visible: boolean }) => Promise<{ shown: boolean }>;
  showFloatingBubble: (options: { visible?: boolean; label?: string }) => Promise<{ shown: boolean }>;
  openAppByPackage: (options: { packageName: string }) => Promise<{ opened: boolean }>;
  openZaloChat: (options: { phone: string }) => Promise<{ opened: boolean }>;
  findAndCallContact: (options: {
    query: string;
    fallbackPhone?: string;
  }) => Promise<{ called: boolean; name?: string; phone?: string }>;
  sendSms: (options: { phone: string; message: string }) => Promise<{ sent: boolean }>;
  startWakeWordService: () => Promise<{ active: boolean }>;
  stopWakeWordService: () => Promise<{ active: boolean }>;
  scanBluetoothPrinters: () => Promise<{ devices: Array<{ name: string; address: string }> }>;
  printEscPos: (options: { address: string; text: string }) => Promise<{ printed: boolean }>;
  isGpsEnabled: () => Promise<{ enabled: boolean }>;
  openLocationSettings: () => Promise<{ opened: boolean }>;
  getCurrentGpsLocation: () => Promise<{
    ok: boolean;
    lat?: number;
    lon?: number;
    accuracy?: number;
    permissionDenied?: boolean;
    message?: string;
  }>;
  openGoogleMapsDirections: (options: {
    originLat?: number;
    originLon?: number;
    destLat?: number;
    destLon?: number;
    destQuery?: string;
    travelMode?: 'driving' | 'bike' | 'foot';
  }) => Promise<{ opened: boolean }>;
  openExternalUrl: (options: { url: string }) => Promise<{ opened: boolean }>;
  startNativeSpeechRecognition: () => Promise<{
    started: boolean;
    unavailable?: boolean;
    permissionDenied?: boolean;
  }>;
  stopNativeSpeechRecognition: () => Promise<{ stopped: boolean }>;
  saveSecureApiKeys: (options: { payload: string }) => Promise<{ saved: boolean; encrypted: boolean }>;
  loadSecureApiKeys: () => Promise<{ payload: string; encrypted: boolean }>;
  clearSecureApiKeys: () => Promise<{ cleared: boolean }>;
  requestAddQuickSettingsTile: () => Promise<{ requested: boolean; message?: string }>;
  replayLastNotificationTenTimes: (options?: {
    fallbackText?: string;
  }) => Promise<{ started: boolean }>;
  syncNotificationTtsConfig: (options: {
    enabled: boolean;
    volume: number;
    persona: string;
  }) => Promise<{ ok: boolean }>;
  getRecentNativeNotifications: () => Promise<{
    items: Array<{
      uniqueKey: string;
      notifId: number;
      postTime: number;
      packageName: string;
      appName: string;
      sender: string;
      message: string;
      logLine: string;
      timestamp: number;
    }>;
  }>;
  speakNativeTts: (options: {
    text: string;
    interrupt?: boolean;
  }) => Promise<{ spoken: boolean }>;
  addListener: (
    eventName:
      | 'nativeNotification'
      | 'lockScreenWake'
      | 'ambientNoiseDb'
      | 'nativeSpeechResult'
      | 'nativeSpeechError'
      | 'nativeSpeechEnd',
    listenerFunc: (data: any) => void
  ) => Promise<PluginListenerHandle>;
}

const ViLuongBridge = Capacitor.isNativePlatform()
  ? registerPlugin<ViLuongBridgePlugin>('ViLuongBridge')
  : null;

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function getBridge(): ViLuongBridgePlugin | null {
  return ViLuongBridge;
}

export interface BrowserSpeechRecLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: (e: {
    resultIndex: number;
    results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
  }) => void;
  onerror: (ev?: { error?: string }) => void;
  onend: () => void;
  start: () => void;
  stop: () => void;
}

export type SpeechRecConstructor = new () => BrowserSpeechRecLike;

export function getBrowserSpeechRecCtor(): SpeechRecConstructor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecConstructor;
    webkitSpeechRecognition?: SpeechRecConstructor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function createUnifiedSpeechRecCtor(): SpeechRecConstructor | null {
  if (isNativeAndroid() && ViLuongBridge?.startNativeSpeechRecognition) {
    return class NativeSpeechRecognizerWrapper implements BrowserSpeechRecLike {
      lang = 'vi-VN';
      continuous = false;
      interimResults = true;
      onresult: BrowserSpeechRecLike['onresult'] = () => {};
      onerror: BrowserSpeechRecLike['onerror'] = () => {};
      onend: BrowserSpeechRecLike['onend'] = () => {};

      private handles: PluginListenerHandle[] = [];
      private stopped = false;

      async start() {
        this.stopped = false;
        this.cleanupHandles();
        if (!ViLuongBridge) {
          this.onerror({ error: 'unavailable' });
          return;
        }
        try {
          const h1 = await ViLuongBridge.addListener(
            'nativeSpeechResult',
            (data: { text?: string; isFinal?: boolean }) => {
              if (this.stopped) return;
              const transcript = data?.text || '';
              if (!transcript) return;
              this.onresult({
                resultIndex: 0,
                results: {
                  length: 1,
                  0: {
                    isFinal: Boolean(data?.isFinal),
                    0: { transcript },
                  },
                },
              });
            }
          );
          const h2 = await ViLuongBridge.addListener(
            'nativeSpeechError',
            (data: { code?: number }) => {
              if (this.stopped) return;
              this.cleanupHandles();
              this.onerror({ error: data?.code === 9 ? 'not-allowed' : 'network' });
              this.onend();
            }
          );
          const h3 = await ViLuongBridge.addListener('nativeSpeechEnd', () => {
            if (this.stopped) return;
            this.cleanupHandles();
            this.onend();
          });
          this.handles = [h1, h2, h3];

          const res = await ViLuongBridge.startNativeSpeechRecognition();
          if (!res?.started) {
            this.cleanupHandles();
            this.onerror({
              error: res?.permissionDenied ? 'not-allowed' : 'service-not-allowed',
            });
          }
        } catch {
          this.cleanupHandles();
          this.onerror({ error: 'service-not-allowed' });
        }
      }

      stop() {
        this.stopped = true;
        this.cleanupHandles();
        ViLuongBridge?.stopNativeSpeechRecognition?.().catch(() => {});
      }

      private cleanupHandles() {
        this.handles.forEach((h) => {
          void h.remove().catch(() => {});
        });
        this.handles = [];
      }
    };
  }

  return getBrowserSpeechRecCtor();
}

export async function nativeCallPhone(phone: string, contactName = ''): Promise<boolean> {
  const cleanPhone = (phone || '').trim();
  if (!cleanPhone && !contactName) return false;
  if (isNativeAndroid() && ViLuongBridge?.findAndCallContact) {
    try {
      const res = await ViLuongBridge.findAndCallContact({
        query: contactName || cleanPhone,
        fallbackPhone: normalizeVNPhone(cleanPhone) || cleanPhone,
      });
      if (res?.called) return true;
    } catch {
      // Fallback below
    }
  }
  const dialTarget = normalizeVNPhone(cleanPhone) || cleanPhone;
  if (!dialTarget) return false;
  const a = document.createElement('a');
  a.href = `tel:${dialTarget}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  return true;
}

export async function nativeOpenZalo(phone: string): Promise<boolean> {
  const clean = normalizeVNPhone(phone).replace(/[^\d]/g, '');
  if (!clean) return false;
  if (isNativeAndroid() && ViLuongBridge?.openZaloChat) {
    try {
      const res = await ViLuongBridge.openZaloChat({ phone: clean });
      if (res?.opened) return true;
    } catch {
      // Fallback below
    }
  }
  const url = `https://zalo.me/${clean}`;
  window.open(url, '_blank', 'noopener,noreferrer');
  return true;
}

export async function nativeOpenApp(
  appName: string
): Promise<{ opened: boolean; note: string }> {
  const clean = (appName || '').trim();
  const lower = clean.toLowerCase();
  const pkgMap: Array<{ keywords: string[]; pkg: string; label: string; web: string }> = [
    { keywords: ['zalo'], pkg: 'com.zing.zalo', label: 'Zalo', web: 'https://chat.zalo.me' },
    { keywords: ['messenger'], pkg: 'com.facebook.orca', label: 'Messenger', web: 'https://www.messenger.com' },
    { keywords: ['facebook', 'fb'], pkg: 'com.facebook.katana', label: 'Facebook', web: 'https://www.facebook.com' },
    { keywords: ['youtube'], pkg: 'com.google.android.youtube', label: 'YouTube', web: 'https://www.youtube.com' },
    { keywords: ['tiktok'], pkg: 'com.ss.android.ugc.trill', label: 'TikTok', web: 'https://www.tiktok.com' },
    { keywords: ['google maps', 'maps', 'bản đồ', 'ban do'], pkg: 'com.google.android.apps.maps', label: 'Google Maps', web: 'https://maps.google.com' },
    { keywords: ['vietcombank', 'vcb'], pkg: 'com.VCB', label: 'VCB Digibank', web: 'https://vcbdigibank.vietcombank.com.vn' },
    { keywords: ['mbbank', 'mb bank'], pkg: 'com.mbmobile', label: 'MB Bank', web: 'https://mbbank.com.vn' },
    { keywords: ['techcombank', 'tcb'], pkg: 'vn.com.techcombank.bb.app', label: 'Techcombank', web: 'https://techcombank.com' },
    { keywords: ['momo'], pkg: 'com.mservice.momotransfer', label: 'MoMo', web: 'https://momo.vn' },
  ];

  const matched = pkgMap.find((m) => m.keywords.some((k) => lower.includes(k)));
  if (isNativeAndroid() && ViLuongBridge?.openAppByPackage && matched) {
    try {
      const res = await ViLuongBridge.openAppByPackage({ packageName: matched.pkg });
      if (res?.opened) {
        return { opened: true, note: `Đã mở ứng dụng ${matched.label}` };
      }
    } catch {
      // Fallback below
    }
  }

  if (matched) {
    window.open(matched.web, '_blank', 'noopener,noreferrer');
    return { opened: true, note: `Đang mở ${matched.label}` };
  }
  return { opened: false, note: `Chưa tìm thấy ứng dụng "${clean}" trên thiết bị.` };
}

export async function nativeGetCurrentGpsLocation(): Promise<{
  ok: boolean;
  lat?: number;
  lon?: number;
  accuracy?: number;
  permissionDenied?: boolean;
  message?: string;
} | null> {
  if (!ViLuongBridge?.getCurrentGpsLocation) return null;
  try {
    return await ViLuongBridge.getCurrentGpsLocation();
  } catch {
    return null;
  }
}

export async function nativeGetCurrentGps(): Promise<{
  ok: boolean;
  lat?: number;
  lon?: number;
  accuracy?: number;
  permissionDenied?: boolean;
  gpsDisabled?: boolean;
  message?: string;
}> {
  if (isNativeAndroid()) {
    const enabled = await nativeIsGpsEnabled();
    if (enabled === false) {
      return {
        ok: false,
        gpsDisabled: true,
        message: 'GPS / Vị trí trên điện thoại đang tắt. Anh vui lòng bật Vị trí để định vị.',
      };
    }

    try {
      const perms = await Geolocation.checkPermissions();
      if (perms.location !== 'granted' && perms.coarseLocation !== 'granted') {
        const req = await Geolocation.requestPermissions();
        if (req.location !== 'granted' && req.coarseLocation !== 'granted') {
          return {
            ok: false,
            permissionDenied: true,
            message: 'Chưa cấp quyền Vị trí (GPS) cho ứng dụng.',
          };
        }
      }
      const pos = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 8000,
        maximumAge: 15000,
      });
      if (pos?.coords) {
        return {
          ok: true,
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
        };
      }
    } catch {
      // Fallback to native Android LocationManager plugin
    }

    const nativeLoc = await nativeGetCurrentGpsLocation();
    if (nativeLoc) return nativeLoc;
  }

  if (typeof navigator !== 'undefined' && navigator.geolocation) {
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          resolve({
            ok: true,
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
          });
        },
        (err) => {
          resolve({
            ok: false,
            permissionDenied: err.code === 1,
            message:
              err.code === 1
                ? 'Trình duyệt hoặc máy chưa cấp quyền Vị trí (GPS).'
                : 'Không bắt được tín hiệu GPS lúc này.',
          });
        },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 }
      );
    });
  }

  return { ok: false, message: 'Thiết bị không hỗ trợ định vị GPS.' };
}

export async function nativeIsGpsEnabled(): Promise<boolean | null> {
  if (!ViLuongBridge?.isGpsEnabled) return null;
  try {
    const res = await ViLuongBridge.isGpsEnabled();
    return Boolean(res?.enabled);
  } catch {
    return null;
  }
}

export async function nativeOpenLocationSettings(): Promise<boolean> {
  if (!ViLuongBridge?.openLocationSettings) return false;
  try {
    const res = await ViLuongBridge.openLocationSettings();
    return Boolean(res?.opened);
  } catch {
    return false;
  }
}

export function buildGoogleMapsDirectionsUrl(options: {
  originLat?: number;
  originLon?: number;
  originAddress?: string;
  destLat?: number;
  destLon?: number;
  destQuery?: string;
  travelMode?: 'driving' | 'bike' | 'foot';
}): string {
  const dest =
    options.destLat != null && options.destLon != null
      ? `${options.destLat},${options.destLon}`
      : encodeURIComponent(options.destQuery || '');
  const origin =
    options.originLat != null && options.originLon != null
      ? `&origin=${options.originLat},${options.originLon}`
      : options.originAddress
        ? `&origin=${encodeURIComponent(options.originAddress)}`
        : '';
  const mode =
    options.travelMode === 'bike'
      ? 'bicycling'
      : options.travelMode === 'foot'
        ? 'walking'
        : 'driving';
  return `https://www.google.com/maps/dir/?api=1${origin}&destination=${dest}&travelmode=${mode}`;
}

export async function nativeOpenGoogleMapsDirections(options: {
  originLat?: number;
  originLon?: number;
  destLat?: number;
  destLon?: number;
  destQuery?: string;
  travelMode?: 'driving' | 'bike' | 'foot';
}): Promise<boolean> {
  if (ViLuongBridge?.openGoogleMapsDirections) {
    try {
      const res = await ViLuongBridge.openGoogleMapsDirections(options);
      if (res?.opened) return true;
    } catch {
      // Fallback below
    }
  }
  const url = buildGoogleMapsDirectionsUrl(options);
  if (!url) return false;
  window.open(url, '_blank', 'noopener,noreferrer');
  return true;
}

export async function nativeOpenExternalUrl(url: string): Promise<boolean> {
  const safe = (url || '').trim();
  if (!safe.startsWith('https://')) return false;
  if (ViLuongBridge?.openExternalUrl) {
    try {
      const res = await ViLuongBridge.openExternalUrl({ url: safe });
      if (res?.opened) return true;
    } catch {
      // Fallback below
    }
  }
  if (isNativeAndroid()) {
    window.location.href = safe;
    return true;
  }
  window.open(safe, '_blank', 'noopener,noreferrer');
  return true;
}

export async function nativeSetMonitoredPackages(packages: string[]): Promise<void> {
  if (!ViLuongBridge?.setMonitoredPackages) return;
  try {
    await ViLuongBridge.setMonitoredPackages({ packages });
  } catch {
    // Ignore on preview/older native shells
  }
}

export async function nativeReplayLastNotificationTenTimes(
  fallbackText?: string
): Promise<boolean> {
  if (!ViLuongBridge?.replayLastNotificationTenTimes) return false;
  try {
    const res = await ViLuongBridge.replayLastNotificationTenTimes({ fallbackText });
    return Boolean(res?.started);
  } catch {
    return false;
  }
}

export async function nativeSyncNotificationTtsConfig(options: {
  enabled: boolean;
  volume: number;
  persona: string;
}): Promise<void> {
  if (!ViLuongBridge?.syncNotificationTtsConfig) return;
  try {
    await ViLuongBridge.syncNotificationTtsConfig(options);
  } catch {
    // Ignore on web preview
  }
}

export async function nativeGetRecentNativeNotifications() {
  if (!ViLuongBridge?.getRecentNativeNotifications) return [];
  try {
    const res = await ViLuongBridge.getRecentNativeNotifications();
    return Array.isArray(res?.items) ? res.items : [];
  } catch {
    return [];
  }
}

export async function nativeSpeakNativeTts(
  text: string,
  interrupt = true
): Promise<boolean> {
  if (!ViLuongBridge?.speakNativeTts) return false;
  try {
    const res = await ViLuongBridge.speakNativeTts({ text, interrupt });
    return Boolean(res?.spoken);
  } catch {
    return false;
  }
}
