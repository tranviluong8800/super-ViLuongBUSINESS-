import {
  AssistantPlaceCard,
  AssistantShoppingItem,
  Customer,
  InventoryItem,
  Order,
  TabId,
} from '../types/app';
import {
  MACHINE_CATALOG,
  searchMachineCatalog,
  suggestMachineComboOffline,
} from '../data/machineCatalog';
import { getBridge, isNativeAndroid } from './capacitorBridge';
import { formatVND } from './format';
import { loadServiceApiKeys } from '../services/serviceKeys';

const ONLINE_API_TIMEOUT_MS = 15000;

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = ONLINE_API_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

export type AssistantIntentResult =
  | {
      kind: 'weather_query';
      rawQuery: string;
      locationLabel: string;
    }
  | {
      kind: 'read_today_notifications';
    }
  | {
      kind: 'navigate_tab';
      tab: TabId;
      label: string;
    }
  | {
      kind: 'search_orders';
      customerQuery: string;
    }
  | {
      kind: 'delete_order_request';
      customerQuery: string;
    }
  | {
      kind: 'business_qa';
      rawQuery: string;
    }
  | {
      kind: 'open_app';
      appName: string;
    }
  | {
      kind: 'send_message';
      contactName: string;
      phone?: string;
      channel: 'zalo' | 'messenger' | 'sms';
      messageText: string;
    }
  | {
      kind: 'call_contact';
      contactName: string;
      phone: string;
    }
  | {
      kind: 'maps_directions';
      destination: string;
      embedUrl: string;
      mapsUrl: string;
    }
  | {
      kind: 'maps_search';
      query: string;
      embedUrl: string;
      mapsUrl: string;
    }
  | {
      kind: 'shopping';
      productQuery: string;
      items: AssistantShoppingItem[];
    }
  | {
      kind: 'play_music';
      songTitle: string;
      artist: string;
      videoId?: string;
    }
  | {
      kind: 'stop_music';
    }
  | null;

const KNOWN_YOUTUBE_SONGS: Array<{ keys: string[]; title: string; artist: string; videoId: string }> = [
  { keys: ['anh nhớ em', 'anh nho em', 'tuấn hưng'], title: 'Anh Nhớ Em', artist: 'Tuấn Hưng', videoId: '18fK4lQ2y2M' },
  { keys: ['tìm lại bầu trời', 'tim lai bau troi'], title: 'Tìm Lại Bầu Trời', artist: 'Tuấn Hưng', videoId: 'U9H8y8l2S6c' },
  { keys: ['nắm lấy tay anh', 'nam lay tay anh'], title: 'Nắm Lấy Tay Anh', artist: 'Tuấn Hưng', videoId: 'N5kY-4y58fI' },
  { keys: ['bolero', 'nhạc vàng', 'nhạc trữ tình'], title: 'Liên Khúc Nhạc Bolero Trữ Tình', artist: 'Nhiều Ca Sĩ', videoId: '7X8II6J-6mU' },
  { keys: ['cắt đôi nỗi sầu', 'cat doi noi sau'], title: 'Cắt Đôi Nỗi Sầu', artist: 'Tăng Duy Tân', videoId: 'H3kX9n2kM8c' },
  { keys: ['sóng gió', 'song gio'], title: 'Sóng Gió', artist: 'Jack & K-ICM', videoId: 'j8U06veqxdU' },
  { keys: ['nơi này có anh', 'noi nay co anh'], title: 'Nơi Này Có Anh', artist: 'Sơn Tùng M-TP', videoId: 'FN7ALfpGxiI' },
];

const EXTRA_SAVED_CONTACTS: Array<{ name: string; phone: string }> = [
  { name: 'Mẹ', phone: '0908112233' },
  { name: 'Ba', phone: '0908223344' },
  { name: 'Vợ', phone: '0909556677' },
  { name: 'Anh Sơn', phone: '0909123456' },
  { name: 'Chị Lan', phone: '0912345678' },
];

export function stripAccentsLower(str: string): string {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

export function matchCustomerOrContact(
  query: string,
  customers: Customer[]
): { name: string; phone: string } | null {
  const q = stripAccentsLower(query).replace(/^(anh|chi|chu|bac|em|co)\s+/i, '');
  if (!q) return null;

  for (const c of customers) {
    const cNorm = stripAccentsLower(c.name);
    if (cNorm.includes(q) || q.includes(cNorm) || cNorm.split(' ').some((w) => w === q)) {
      return { name: c.name, phone: c.phone };
    }
  }
  for (const c of EXTRA_SAVED_CONTACTS) {
    const cNorm = stripAccentsLower(c.name);
    if (cNorm.includes(q) || q.includes(cNorm) || cNorm.split(' ').some((w) => w === q)) {
      return c;
    }
  }
  return null;
}

/**
 * Opens an app via native deep link with safe automatic web fallback (never blank screen).
 */
export function openDeepLink(deepLinkUrl: string, fallbackWebUrl: string): void {
  const isAndroid = /android/i.test(navigator.userAgent);
  const bridge = getBridge();

  if (bridge && deepLinkUrl.startsWith('com.')) {
    bridge.openAppByPackage({ packageName: deepLinkUrl }).catch(() => {
      openWebLink(fallbackWebUrl);
    });
    return;
  }

  let hidden = false;
  const onVis = () => {
    if (document.hidden) hidden = true;
  };
  document.addEventListener('visibilitychange', onVis);

  try {
    if (deepLinkUrl.startsWith('tel:') || deepLinkUrl.startsWith('sms:')) {
      const link = document.createElement('a');
      link.href = deepLinkUrl;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => document.removeEventListener('visibilitychange', onVis), 1500);
      return;
    }

    if (isAndroid || isNativeAndroid()) {
      const link = document.createElement('a');
      link.href = deepLinkUrl;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      window.setTimeout(() => {
        document.removeEventListener('visibilitychange', onVis);
        if (!hidden && fallbackWebUrl) {
          openWebLink(fallbackWebUrl);
        }
      }, 1150);
    } else {
      document.removeEventListener('visibilitychange', onVis);
      openWebLink(fallbackWebUrl);
    }
  } catch {
    document.removeEventListener('visibilitychange', onVis);
    openWebLink(fallbackWebUrl);
  }
}

function openWebLink(url: string): void {
  if (!url) return;
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

/**
 * Shared self-audio guard state across TabAssistant, FloatingAssistantBubble, and TTS.
 */
interface GlobalSelfAudioState {
  isMusicPlaying: boolean;
  isSpeakingOutput: boolean;
  songTitle: string;
  songArtist: string;
}

const globalSelfAudioState: GlobalSelfAudioState = {
  isMusicPlaying: false,
  isSpeakingOutput: false,
  songTitle: '',
  songArtist: '',
};

export function setGlobalSelfAudioState(patch: Partial<GlobalSelfAudioState>): void {
  Object.assign(globalSelfAudioState, patch);
}

export function getGlobalSelfAudioState(): GlobalSelfAudioState {
  return { ...globalSelfAudioState };
}

/**
 * Checks strictly if transcript matches the exact wake word "ok trợ lý"
 * (normalized lowercase, collapsed whitespace, exact "ok trợ lý" or starting with "ok trợ lý ").
 * Rejects close/casual phrases like "ok trợ lý ơi", "ô kê", "trợ lý ơi".
 */
export function isExactWakeWord(transcript: string): boolean {
  if (!transcript) return false;
  const norm = transcript
    .toLowerCase()
    .replace(/[,.!?;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return false;

  const normNoAccent = stripAccentsLower(transcript)
    .replace(/[,.!?;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (normNoAccent === 'ok tro ly oi' || normNoAccent.startsWith('ok tro ly oi ')) {
    return false;
  }

  return (
    norm === 'ok trợ lý' ||
    norm.startsWith('ok trợ lý ') ||
    normNoAccent === 'ok tro ly' ||
    normNoAccent.startsWith('ok tro ly ')
  );
}

/**
 * Extracts the command portion following the "ok trợ lý" wake phrase.
 */
export function extractAfterWakeWord(transcript: string): string {
  return transcript
    .replace(/^\s*ok\s+(?:trợ\s+lý|tro\s+ly)(?:[,.\s!?;:]+|$)/i, '')
    .trim();
}

/**
 * Checks if user spoke a stop/close/end command to dismiss the assistant bubble and return to IDLE.
 */
export function isEndConversationCommand(transcript: string): boolean {
  if (!transcript) return false;
  const clean = stripAccentsLower(transcript)
    .replace(/[,.!?;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return false;

  return (
    clean === 'ket thuc' ||
    clean === 'ket thuc cuoc tro chuyen' ||
    clean === 'dong' ||
    clean === 'dong tro ly' ||
    clean === 'dong bong bong' ||
    clean === 'tat' ||
    clean === 'tat tro ly' ||
    clean === 'tam biet' ||
    clean === 'huy' ||
    clean === 'thoi' ||
    clean === 'xong roi' ||
    clean === 'ngung' ||
    clean === 'dung lai' ||
    clean.startsWith('ket thuc ') ||
    clean.startsWith('tat tro ly ') ||
    clean.startsWith('dong tro ly ')
  );
}

/**
 * Real-time ambient noise meter (dB) using WebAudio AnalyserNode.
 * Rejects low background TV/ambient murmur (< minDb, default 40dB).
 */
export function createAmbientNoiseMonitor(
  onSampleDb: (db: number) => void
): { stop: () => void } {
  let stopped = false;
  let rafId: number | null = null;
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;

  (async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) return;
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: false,
        },
      });
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      ctx = new Ctx();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      let lastReport = 0;

      const tick = (ts: number) => {
        if (stopped) return;
        analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const norm = (data[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / data.length);
        const db = Math.max(0, Math.round(20 * Math.log10(rms + 1e-5) + 92));
        if (ts - lastReport >= 160) {
          lastReport = ts;
          onSampleDb(db);
        }
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    } catch {
      // Mic permission unavailable or blocked; degrade cleanly
    }
  })();

  return {
    stop: () => {
      stopped = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      stream?.getTracks().forEach((t) => t.stop());
      ctx?.close().catch(() => {});
    },
  };
}

/**
 * Hardware double-shake listener (2 shakes within 900ms) for lock-screen backup wake.
 */
export function attachDoubleShakeListener(onDoubleShake: () => void): () => void {
  if (typeof window === 'undefined' || !('DeviceMotionEvent' in window)) {
    return () => {};
  }
  let lastPeakAt = 0;
  let lastTriggerAt = 0;

  const handler = (ev: DeviceMotionEvent) => {
    const acc = ev.accelerationIncludingGravity || ev.acceleration;
    if (!acc) return;
    const mag = Math.hypot(acc.x || 0, acc.y || 0, acc.z || 0);
    if (mag >= 21) {
      const now = Date.now();
      if (now - lastTriggerAt < 2500) return;
      if (now - lastPeakAt > 180 && now - lastPeakAt <= 900) {
        lastPeakAt = 0;
        lastTriggerAt = now;
        onDoubleShake();
      } else if (now - lastPeakAt > 900) {
        lastPeakAt = now;
      }
    }
  };

  window.addEventListener('devicemotion', handler);
  return () => window.removeEventListener('devicemotion', handler);
}

export function ensureFollowUpQuestion(replyText: string): string {
  const clean = replyText.trim();
  if (!clean) return 'Dạ em nghe đây ạ. Anh cần gì nữa không?';
  if (/anh cần gì nữa không\??$/i.test(clean)) return clean;
  return `${clean}\n\nAnh cần gì nữa không?`;
}

/**
 * Checks if user explicitly asked to stop/pause music.
 */
export function isStopMusicCommand(transcript: string): boolean {
  const norm = stripAccentsLower(transcript);
  return (
    norm.includes('dung nhac') ||
    norm.includes('tat nhac') ||
    norm.includes('ngung nhac') ||
    norm.includes('tam dung nhac') ||
    norm.includes('stop music')
  );
}

const KNOWN_SELF_AUDIO_PHRASES = [
  'anh nho em',
  'tim lai bau troi',
  'nam lay tay anh',
  'cat doi noi sau',
  'noi nay co anh',
  'song gio',
  'tuan hung',
  'son tung',
  'jack',
  'bolero',
  'giot nuoc mat',
  'le roi',
  'doi mi',
  'chia tay',
  'ky niem',
  'co don',
  'hanh phuc',
  'yeu thuong',
  'tinh yeu',
  'bau troi',
  'noi nho',
  'giac mo',
  'khoc tham',
  'xin loi em',
  'anh van nho',
  'yeu em',
  'thuong em',
  'nho em nhieu',
  'muon mang',
];

/**
 * Returns true if the recognized speech looks like our own music/lyrics or background noise
 * instead of an intentional command while audio is playing.
 */
export function isSelfAudio(
  transcript: string,
  currentSong?: { title?: string; artist?: string } | null
): boolean {
  const norm = stripAccentsLower(transcript);
  if (!norm) return true;

  // Never block exact wake word or explicit stop-music command
  if (isExactWakeWord(transcript) || isStopMusicCommand(transcript)) {
    return false;
  }

  // If transcript matches currently playing song title/artist tokens
  const songTitleNorm = stripAccentsLower(currentSong?.title || globalSelfAudioState.songTitle || '');
  const songArtistNorm = stripAccentsLower(currentSong?.artist || globalSelfAudioState.songArtist || '');
  if (songTitleNorm && norm.includes(songTitleNorm)) return true;
  if (songArtistNorm && norm.includes(songArtistNorm)) return true;

  // If transcript contains known ballad lyric snippets
  if (KNOWN_SELF_AUDIO_PHRASES.some((phrase) => norm.includes(phrase))) {
    return true;
  }

  // Single short syllable / unclear fragment during loudspeaker playback -> likely music bleed
  const words = norm.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return true;

  return false;
}

/**
 * Requests browser microphone with hardware Acoustic Echo Cancellation enabled
 * to suppress speaker playback bleeding back into the mic.
 */
export async function requestAecMicrophone(): Promise<boolean> {
  if (!navigator.mediaDevices?.getUserMedia) return false;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      },
    });
    stream.getTracks().forEach((t) => t.stop());
    return true;
  } catch {
    return false;
  }
}

/**
 * Plays a gentle crystal 0.2s "ting" chime using Audio + WAV Blob URL (soft max volume 0.3).
 */
let cachedTingUrl: string | null = null;
function buildSoftTingWavUrl(): string {
  if (cachedTingUrl) return cachedTingUrl;
  const sampleRate = 22050;
  const durationSec = 0.2;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const env = Math.exp(-t * 18);
    const wave =
      (Math.sin(2 * Math.PI * 1046.5 * t) * 0.65 +
        Math.sin(2 * Math.PI * 1567.98 * t) * 0.35) *
      env;
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, wave)) * 11000, true);
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  cachedTingUrl = URL.createObjectURL(blob);
  return cachedTingUrl;
}

export function playTingSound(
  enabled = true,
  volumePercent = 70,
  reason = 'bắt đầu nghe'
): void {
  if (!enabled) return;
  try {
    console.log(`TING - ${reason}`);
    const audio = new Audio(buildSoftTingWavUrl());
    audio.volume = Math.max(0.05, Math.min(0.3, (volumePercent / 100) * 0.3));
    audio.play().catch(() => {});
  } catch {
    // Ignore autoplay restriction
  }
}

export function buildShoppingItemsForProduct(productQuery: string): AssistantShoppingItem[] {
  const clean = productQuery.trim() || 'Sản phẩm đang tìm';
  const norm = stripAccentsLower(clean);
  const q = encodeURIComponent(clean);

  let refLow = '120.000 đ';
  let refMid = '280.000 đ';
  let refHigh = '450.000 đ';
  let refDeal = '99.000 đ';

  if (
    norm.includes('may may') ||
    norm.includes('may go') ||
    norm.includes('may chat') ||
    norm.includes('in logo') ||
    norm.includes('ep logo') ||
    norm.includes('lang da') ||
    norm.includes('giay da') ||
    norm.includes('ba lo') ||
    norm.includes('tui xach')
  ) {
    refLow = '2.800.000 đ';
    refMid = '5.000.000 đ';
    refHigh = '7.500.000 đ';
    refDeal = '2.500.000 đ';
  } else if (norm.includes('giay')) {
    refLow = '189.000 đ';
    refMid = '320.000 đ';
    refHigh = '590.000 đ';
    refDeal = '159.000 đ';
  } else if (norm.includes('noi chien') || norm.includes('may hut bui') || norm.includes('quat') || norm.includes('bep')) {
    refLow = '490.000 đ';
    refMid = '790.000 đ';
    refHigh = '1.290.000 đ';
    refDeal = '420.000 đ';
  } else if (norm.includes('ao') || norm.includes('quan') || norm.includes('tui') || norm.includes('balo') || norm.includes('vi') || norm.includes('that lung')) {
    refLow = '115.000 đ';
    refMid = '220.000 đ';
    refHigh = '380.000 đ';
    refDeal = '89.000 đ';
  }

  return [
    {
      store: 'Shopee',
      title: `${clean} (Shopee Mall chính hãng)`,
      price: `Tham khảo từ ${refLow} — Giao nhanh 2h`,
      image: '/src/assets/images/machine_postbed_sewing_1796673001911.jpg',
      deepLink: `shopee://search?keyword=${q}`,
      fallbackWeb: `https://shopee.vn/search?keyword=${q}`,
      badgeColor: '#EE4D2D',
    },
    {
      store: 'Lazada',
      title: `${clean} — LazMall ưu đãi`,
      price: `Tham khảo từ ${refMid} — Freeship`,
      image: '/src/assets/images/machine_toe_lasting_1796673002530.jpg',
      deepLink: `lazada://search?q=${q}`,
      fallbackWeb: `https://www.lazada.vn/catalog/?q=${q}`,
      badgeColor: '#0F146D',
    },
    {
      store: 'Tiki',
      title: `${clean} — TikiTrading 2H`,
      price: `Tham khảo từ ${refHigh} — Hàng chuẩn 100%`,
      image: '/src/assets/images/machine_hydraulic_cutter_1796673001216.jpg',
      deepLink: `tiki://search?q=${q}`,
      fallbackWeb: `https://tiki.vn/search?q=${q}`,
      badgeColor: '#1A94FF',
    },
    {
      store: 'TikTok Shop',
      title: `${clean} — TikTok Shop Deal Hot`,
      price: `Tham khảo từ ${refDeal} — Voucher Live`,
      image: '/src/assets/images/machine_logo_embosser_1796673001849.jpg',
      deepLink: `snssdk1128://search?keyword=${q}`,
      fallbackWeb: `https://www.tiktok.com/search?q=${q}`,
      badgeColor: '#111827',
    },
  ];
}

function extractCityFromWeatherQuery(text: string): string {
  const norm = stripAccentsLower(text);
  const cities: Array<[string, string]> = [
    ['ha noi', 'Hà Nội'],
    ['da nang', 'Đà Nẵng'],
    ['da lat', 'Đà Lạt'],
    ['can tho', 'Cần Thơ'],
    ['hai phong', 'Hải Phòng'],
    ['nha trang', 'Nha Trang'],
    ['vung tau', 'Vũng Tàu'],
    ['hue', 'Huế'],
    ['phu quoc', 'Phú Quốc'],
    ['binh duong', 'Bình Dương'],
    ['dong nai', 'Đồng Nai'],
    ['bien hoa', 'Biên Hòa'],
    ['long an', 'Long An'],
    ['ho chi minh', 'TP. Hồ Chí Minh'],
    ['sai gon', 'TP. Hồ Chí Minh'],
    ['hcm', 'TP. Hồ Chí Minh'],
    ['binh tan', 'TP. Hồ Chí Minh'],
  ];
  for (const [key, label] of cities) {
    if (norm.includes(key)) return label;
  }
  const customMatch = text.match(/(?:ở|tại)\s+([A-ZÀ-Ỹa-zà-ỹ0-9\s]{2,25}?)(?:\s+(?:hôm nay|tối nay|ngày mai|có mưa|thế nào|sao)|\?|$)/i);
  if (customMatch?.[1]?.trim()) {
    return customMatch[1].trim();
  }
  return 'TP. Hồ Chí Minh';
}

export function detectLocalIntent(
  rawText: string,
  customers: Customer[]
): AssistantIntentResult {
  const text = rawText.replace(/^ok\s*trợ\s*lý[,.\s]*/i, '').trim();
  const lower = stripAccentsLower(text);

  // 0. ĐỌC THÔNG BÁO HÔM NAY
  if (
    lower.includes('doc thong bao') ||
    lower.includes('thong bao hom nay') ||
    lower.includes('hom nay co thong bao') ||
    lower.includes('doc lai thong bao')
  ) {
    return { kind: 'read_today_notifications' };
  }

  // 0B. ĐIỀU HƯỚNG TAB TRONG APP
  if (
    lower.includes('mo tab') ||
    lower.includes('chuyen sang tab') ||
    lower.includes('vao tab') ||
    lower.includes('xem tab')
  ) {
    if (lower.includes('kho')) return { kind: 'navigate_tab', tab: 'inventory', label: 'Kho máy' };
    if (lower.includes('don')) return { kind: 'navigate_tab', tab: 'orders', label: 'Đơn hàng' };
    if (lower.includes('khach')) return { kind: 'navigate_tab', tab: 'customers', label: 'Khách hàng' };
    if (lower.includes('tong quan') || lower.includes('trang chu'))
      return { kind: 'navigate_tab', tab: 'overview', label: 'Tổng quan' };
    if (lower.includes('thong bao'))
      return { kind: 'navigate_tab', tab: 'notifications', label: 'Đọc thông báo' };
    if (lower.includes('cai dat')) return { kind: 'navigate_tab', tab: 'settings', label: 'Cài đặt' };
  }

  // 0C. TÌM ĐƠN / XÓA ĐƠN CỦA KHÁCH
  const deleteOrderMatch = text.match(/xóa\s*đơn(?:\s*hàng)?(?:\s*của)?\s+(.+)$/i);
  if (deleteOrderMatch?.[1]) {
    return { kind: 'delete_order_request', customerQuery: deleteOrderMatch[1].trim() };
  }
  const searchOrderMatch = text.match(/(?:tìm|xem|tra cứu)\s*đơn(?:\s*hàng)?(?:\s*của)?\s+(.+)$/i);
  if (searchOrderMatch?.[1] && !lower.includes('tao don')) {
    return { kind: 'search_orders', customerQuery: searchOrderMatch[1].trim() };
  }

  // 0D. DỮ LIỆU KINH DOANH LIVE CỦA SHOP
  if (
    lower.includes('doanh thu') ||
    lower.includes('ban duoc bao nhieu') ||
    lower.includes('may gi cho ai') ||
    lower.includes('kho con') ||
    lower.includes('ton kho') ||
    lower.includes('ai con no') ||
    lower.includes('chua coc') ||
    lower.includes('mua may lan')
  ) {
    return { kind: 'business_qa', rawQuery: text };
  }

  // 1. NHẮN TIN (Zalo / Messenger / SMS)
  const msgMatch = text.match(
    /(?:nhắn\s*(?:tin)?(?:\s*(?:zalo|messenger|sms))?\s*(?:cho|tới|đến)\s+)([^:,\n]+?)(?:\s+(?:là|rằng|nội dung|:)\s+(.+))?$/i
  );
  if (msgMatch || lower.startsWith('nhan tin') || lower.startsWith('nhan zalo')) {
    const rawTarget = msgMatch?.[1]?.trim() || 'Anh Sơn';
    const content = msgMatch?.[2]?.trim() || 'Chào bạn, nhắn từ Vĩ Lương Business';
    const channel: 'zalo' | 'messenger' | 'sms' = lower.includes('messenger')
      ? 'messenger'
      : lower.includes('sms')
        ? 'sms'
        : 'zalo';
    const matched = matchCustomerOrContact(rawTarget, customers);
    return {
      kind: 'send_message',
      contactName: matched?.name || rawTarget,
      phone: matched?.phone,
      channel,
      messageText: content,
    };
  }

  // 2. GỌI ĐIỆN
  const callMatch = text.match(/(?:gọi\s*(?:điện)?\s*(?:cho|tới|đến)\s+)(.+)$/i);
  if (callMatch) {
    const target = callMatch[1].trim();
    const matched = matchCustomerOrContact(target, customers);
    return {
      kind: 'call_contact',
      contactName: matched?.name || target,
      phone: matched?.phone || '',
    };
  }

  // 3. CHỈ ĐƯỜNG GOOGLE MAPS
  const dirMatch = text.match(/(?:chỉ đường|dẫn đường|đường đi)\s*(?:tới|đến|ra|về)?\s*(.+)$/i);
  if (dirMatch) {
    const destination = dirMatch[1].trim();
    return {
      kind: 'maps_directions',
      destination,
      embedUrl: `https://maps.google.com/maps?saddr=Current+Location&daddr=${encodeURIComponent(destination)}&output=embed`,
      mapsUrl: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}`,
    };
  }

  // 3B. DỪNG NHẠC / TẮT NHẠC
  if (isStopMusicCommand(text)) {
    return { kind: 'stop_music' };
  }

  // 4. PHÁT NHẠC YOUTUBE
  if (
    lower.startsWith('mo bai') ||
    lower.startsWith('mo nhac') ||
    lower.startsWith('nghe bai') ||
    lower.startsWith('nghe nhac') ||
    lower.startsWith('phat bai') ||
    lower.startsWith('bat bai') ||
    lower.startsWith('bat nhac') ||
    lower.includes('mo bai ') ||
    lower.includes('mo nhac ')
  ) {
    const cleanedSong = text
      .replace(/^(?:mở|nghe|phát|bật)\s*(?:bài|nhạc)?\s*/i, '')
      .trim();
    const parts = cleanedSong.split(/\s+(?:của|-\s*|ca sĩ)\s+/i);
    const titleGuess = parts[0]?.trim() || cleanedSong || 'Anh Nhớ Em';
    const artistGuess = parts[1]?.trim() || '';

    const known = KNOWN_YOUTUBE_SONGS.find((s) =>
      s.keys.some((k) => lower.includes(stripAccentsLower(k)))
    );

    return {
      kind: 'play_music',
      songTitle: known?.title || titleGuess,
      artist: known?.artist || artistGuess || 'Nhạc Việt',
      videoId: known?.videoId,
    };
  }

  // 4B. MỞ ỨNG DỤNG
  const openAppMatch = lower.match(
    /^(?:mo|bat)\s+(zalo|youtube|facebook|tiktok|google maps|maps|zing|zing mp3|vietcombank|momo)\b/i
  );
  if (openAppMatch) {
    return {
      kind: 'open_app',
      appName: openAppMatch[1],
    };
  }

  // 5. THỜI TIẾT THEO NGỮ NGHĨA (tối nay có mưa không, nắng không, ra đường cần áo mưa không...)
  if (
    lower.includes('thoi tiet') ||
    lower.includes('co mua khong') ||
    lower.includes('troi mua') ||
    lower.includes('troi co mua') ||
    lower.includes('troi nang') ||
    lower.includes('nhiet do') ||
    lower.includes('du bao') ||
    lower.includes('nang hay mua') ||
    ((lower.includes('toi nay') || lower.includes('chieu nay') || lower.includes('hom nay')) &&
      (lower.includes('mua') || lower.includes('nang') || lower.includes('lanh') || lower.includes('nong')))
  ) {
    return {
      kind: 'weather_query',
      rawQuery: text,
      locationLabel: extractCityFromWeatherQuery(text),
    };
  }

  // 6. TÌM QUÁN ĂN / ĐỊA ĐIỂM
  if (
    lower.includes('quan an') ||
    lower.includes('quan nhau') ||
    lower.includes('goi y quan') ||
    lower.includes('nha hang') ||
    lower.includes('an ngon') ||
    lower.includes('ca phe') ||
    lower.includes('tra sua')
  ) {
    const cleanQ = text.replace(/^(?:gợi ý cho tôi|gợi ý|tìm)\s*/i, '').trim() || text;
    return {
      kind: 'maps_search',
      query: cleanQ,
      embedUrl: `https://www.openstreetmap.org/export/embed.html?bbox=106.565%2C10.725%2C106.645%2C10.805&layer=mapnik&marker=10.7626%2C106.6022`,
      mapsUrl: `https://www.openstreetmap.org/search?query=${encodeURIComponent(cleanQ)}`,
    };
  }

  // Everything else (shopping semantics, knowledge, math, writing, translation, consulting, machine prices)
  // goes to semantic Gemini first (with smart offline fallback if API unavailable/429)!
  return null;
}

/**
 * Open questions, shopping semantics, weather, knowledge, math, translation & consulting
 * always use smart Gemini reasoning when available (never blocked by hard keyword rules).
 */
export function needsGeminiReasoning(_rawText: string): boolean {
  return true;
}

export async function searchOpenStreetMapPlaces(
  query: string
): Promise<Array<{ title: string; uri: string }>> {
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=vn&q=${encodeURIComponent(
      query
    )}`;
    const res = await fetchWithTimeout(url, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as Array<{
      display_name?: string;
      lat?: string;
      lon?: string;
    }>;
    return data.map((item) => ({
      title: (item.display_name || query).split(',').slice(0, 3).join(','),
      uri: `https://www.openstreetmap.org/?mlat=${item.lat || '10.7626'}&mlon=${
        item.lon || '106.6022'
      }#map=16/${item.lat || '10.7626'}/${item.lon || '106.6022'}`,
    }));
  } catch {
    return [];
  }
}

function wmoCodeToVietnamese(code: number): { label: string; rainy: boolean } {
  if (code === 0) return { label: 'nắng đẹp, ít mây', rainy: false };
  if (code >= 1 && code <= 3) return { label: 'có mây rải rác, nắng nhẹ', rainy: false };
  if (code === 45 || code === 48) return { label: 'có sương mù nhẹ', rainy: false };
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) {
    return { label: 'có mưa rào rải rác', rainy: true };
  }
  if (code >= 95) return { label: 'có mưa rào và giông', rainy: true };
  return { label: 'nhiều mây, dịu mát', rainy: false };
}

export async function resolveYouTubeVideo(
  songQuery: string
): Promise<{ videoId: string; title: string } | null> {
  const clean = (songQuery || '').trim();
  if (!clean) return null;
  const lower = stripAccentsLower(clean);
  const known = KNOWN_YOUTUBE_SONGS.find((s) =>
    s.keys.some((k) => lower.includes(stripAccentsLower(k)))
  );
  if (known) {
    return { videoId: known.videoId, title: `${known.title} - ${known.artist}` };
  }

  const ytKey = loadServiceApiKeys().youtube;
  if (ytKey) {
    try {
      const ytRes = await fetchWithTimeout(
        `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=1&q=${encodeURIComponent(
          clean
        )}&key=${encodeURIComponent(ytKey)}`
      );
      if (ytRes.ok) {
        const ytJson = (await ytRes.json()) as {
          items?: Array<{ id?: { videoId?: string }; snippet?: { title?: string } }>;
        };
        const first = ytJson.items?.[0];
        if (first?.id?.videoId) {
          return {
            videoId: first.id.videoId,
            title: first.snippet?.title || clean,
          };
        }
      }
    } catch {
      // Fall through to server search
    }
  }

  if (!isNativeAndroid()) {
    try {
      const srvRes = await fetchWithTimeout(`/api/youtube/search?q=${encodeURIComponent(clean)}`);
      if (srvRes.ok) {
        const data = (await srvRes.json()) as { ok?: boolean; videoId?: string; title?: string };
        if (data.ok && data.videoId) {
          return { videoId: data.videoId, title: data.title || clean };
        }
      }
    } catch {
      // Ignore proxy errors
    }
  }

  return null;
}

/**
 * Fetches live Vietnam weather via user OpenWeatherMap key (if set) or Open-Meteo API.
 * Throws a clear Vietnamese error on failure instead of returning fake hardcoded data.
 */
export async function fetchLiveWeatherVietnam(
  locationLabel = 'TP. Hồ Chí Minh',
  rawQuery = ''
): Promise<string> {
  const locNorm = stripAccentsLower(locationLabel);
  const qNorm = stripAccentsLower(rawQuery);
  const askTonight = qNorm.includes('toi nay') || qNorm.includes('dem nay');
  const isHcm =
    !locNorm ||
    locNorm.includes('ho chi minh') ||
    locNorm.includes('sai gon') ||
    locNorm.includes('binh tan') ||
    locNorm.includes('hcm');

  let lat = 10.7626;
  let lon = 106.6022;
  let cityName = isHcm ? 'TP. Hồ Chí Minh' : locationLabel;

  if (!isHcm) {
    const preset: Record<string, [number, number]> = {
      'ha noi': [21.0285, 105.8542],
      'da nang': [16.0544, 108.2022],
      'da lat': [11.9404, 108.4583],
      'can tho': [10.0452, 105.7469],
      'hai phong': [20.8449, 106.6881],
      'nha trang': [12.2388, 109.1967],
      'vung tau': [10.4114, 107.1362],
      hue: [16.4637, 107.5909],
      'phu quoc': [10.2899, 103.984],
      'binh duong': [11.173, 106.671],
      'dong nai': [10.9574, 106.8427],
    };
    const hitPreset = Object.entries(preset).find(([k]) => locNorm.includes(k));
    if (hitPreset) {
      lat = hitPreset[1][0];
      lon = hitPreset[1][1];
    } else {
      try {
        const geoRes = await fetchWithTimeout(
          `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(locationLabel)}&count=1&language=vi&format=json`
        );
        if (geoRes.ok) {
          const geoJson = (await geoRes.json()) as {
            results?: Array<{ name?: string; latitude?: number; longitude?: number }>;
          };
          const g = geoJson.results?.[0];
          if (g?.latitude && g?.longitude) {
            lat = g.latitude;
            lon = g.longitude;
            if (g.name) cityName = g.name;
          }
        }
      } catch {
        // Keep coordinates
      }
    }
  }

  // Prefer OpenWeatherMap real API if the user configured an OpenWeather key
  const openWeatherKey = loadServiceApiKeys().openWeather;
  if (openWeatherKey) {
    try {
      const owUrl = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&units=metric&lang=vi&appid=${encodeURIComponent(
        openWeatherKey
      )}`;
      const owRes = await fetchWithTimeout(owUrl);
      if (owRes.ok) {
        const ow = (await owRes.json()) as {
          main?: { temp?: number; humidity?: number };
          weather?: Array<{ description?: string; main?: string }>;
          wind?: { speed?: number };
          name?: string;
        };
        const temp = Math.round(ow.main?.temp ?? 30);
        const humidity = Math.round(ow.main?.humidity ?? 70);
        const wind = Math.round((ow.wind?.speed ?? 3) * 3.6);
        const desc = ow.weather?.[0]?.description || 'có mây';
        const isRain = /rain|thunder|drizzle|mưa/i.test(
          `${ow.weather?.[0]?.main || ''} ${desc}`
        );
        return ensureFollowUpQuestion(
          `Thời tiết ở ${ow.name || cityName} hiện ${desc}, nhiệt độ ${temp}°C, độ ẩm ${humidity}%, gió ${wind} km/h. ${
            isRain
              ? 'Anh nhớ mang theo áo mưa và che chắn hàng hóa cẩn thận nhé.'
              : 'Trời thuận tiện đi giao máy cho khách.'
          }`
        );
      }
    } catch {
      // Fall back to Open-Meteo real API below
    }
  }

  if (isHcm && askTonight) {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&hourly=temperature_2m,precipitation_probability,weather_code&forecast_days=1&timezone=Asia%2FHo_Chi_Minh`;
    const res = await fetchWithTimeout(url);
    if (!res.ok) {
      throw new Error('Không kết nối được máy chủ thời tiết. Anh kiểm tra lại mạng nhé.');
    }
    const data = (await res.json()) as {
      hourly?: {
        temperature_2m?: number[];
        precipitation_probability?: number[];
        weather_code?: number[];
      };
    };
    const tempEvening = Math.round(data.hourly?.temperature_2m?.[20] ?? 29);
    const probEvening = Number(data.hourly?.precipitation_probability?.[20] ?? 0);
    const codeEvening = Number(data.hourly?.weather_code?.[20] ?? 0);
    const { label, rainy } = wmoCodeToVietnamese(codeEvening);
    return ensureFollowUpQuestion(
      `Thời tiết ở TP. Hồ Chí Minh tối nay ${rainy ? label : 'không mưa, trời quang'}, khoảng ${tempEvening} độ, khả năng mưa ${probEvening}%.`
    );
  }

  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,precipitation` +
    `&hourly=precipitation_probability&forecast_days=1&timezone=Asia%2FHo_Chi_Minh`;

  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    throw new Error('Không tải được dữ liệu thời tiết. Anh kiểm tra lại Wi-Fi hoặc OpenWeather Key nhé.');
  }
  const data = (await res.json()) as {
    current?: {
      temperature_2m?: number;
      relative_humidity_2m?: number;
      weather_code?: number;
      wind_speed_10m?: number;
      precipitation?: number;
    };
    hourly?: {
      precipitation_probability?: number[];
    };
  };

  const temp = Math.round(data.current?.temperature_2m ?? 30);
  const humidity = Math.round(data.current?.relative_humidity_2m ?? 74);
  const wind = Math.round(data.current?.wind_speed_10m ?? 11);
  const rainProb = data.hourly?.precipitation_probability?.[new Date().getHours()] ?? 10;
  const { label, rainy } = wmoCodeToVietnamese(Number(data.current?.weather_code ?? 2));
  const hasRain = rainy || rainProb >= 55 || (data.current?.precipitation ?? 0) > 0.2;

  return ensureFollowUpQuestion(
    `Thời tiết ở ${cityName} ${askTonight ? 'tối nay' : 'hôm nay'} ${label}, nhiệt độ ${temp}°C, độ ẩm ${humidity}%, gió ${wind} km/h, khả năng mưa ${rainProb}%. ${
      hasRain
        ? 'Anh nhớ mang theo áo mưa và che chắn hàng hóa cẩn thận nhé.'
        : 'Trời khô ráo thuận tiện đi giao máy cho khách.'
    }`
  );
}

export interface DetailedStormForecast {
  city: string;
  tempC: number;
  condition: string;
  humidity: number;
  windKmh: number;
  isHeavyRainOrStorm: boolean;
  timeLabel: string;
  badgeText: string;
  speechMessage: string;
}

export async function fetchDetailedRainForecast(
  locationLabel = 'Bình Tân, TP.HCM',
  pendingDeliveriesToday = 0,
  coords?: { lat: number; lon: number }
): Promise<DetailedStormForecast | null> {
  const isHaNoi = stripAccentsLower(locationLabel).includes('ha noi');
  const lat = typeof coords?.lat === 'number' ? coords.lat : isHaNoi ? 21.0285 : 10.7626;
  const lon = typeof coords?.lon === 'number' ? coords.lon : isHaNoi ? 105.8542 : 106.6022;

  let resolvedLocation = locationLabel;
  if (coords && typeof window !== 'undefined') {
    try {
      const geoRes = await fetchWithTimeout(`/api/osm/geocode?lat=${lat}&lon=${lon}`);
      if (geoRes.ok) {
        const geoJson = (await geoRes.json()) as { displayName?: string };
        if (geoJson.displayName) {
          const parts = geoJson.displayName
            .split(',')
            .map((p) => p.trim())
            .filter(Boolean);
          resolvedLocation = parts.slice(0, 2).join(', ') || geoJson.displayName;
        }
      }
    } catch {
      // Keep fallback locationLabel
    }
  }

  const shortPlace = resolvedLocation.split(',')[0]?.trim() || 'khu vực của anh';

  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,precipitation` +
      `&hourly=precipitation,precipitation_probability,weather_code&forecast_days=1&timezone=Asia%2FHo_Chi_Minh`;

    const res = await fetchWithTimeout(url);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      current?: {
        temperature_2m?: number;
        relative_humidity_2m?: number;
        weather_code?: number;
        wind_speed_10m?: number;
        precipitation?: number;
      };
      hourly?: {
        precipitation?: number[];
        precipitation_probability?: number[];
        weather_code?: number[];
      };
    };

    const tempC = Math.round(data.current?.temperature_2m ?? 31);
    const humidity = Math.round(data.current?.relative_humidity_2m ?? 75);
    const windKmh = Math.round(data.current?.wind_speed_10m ?? 11);
    const currentCode = Number(data.current?.weather_code ?? 2);
    const currentPrecip = Number(data.current?.precipitation ?? 0);

    const nowHour = new Date().getHours();
    const nextHourIdx = Math.min(23, nowHour + 1);
    const nextProb = Number(data.hourly?.precipitation_probability?.[nextHourIdx] ?? 15);
    const nextPrecip = Number(data.hourly?.precipitation?.[nextHourIdx] ?? 0);
    const nextCode = Number(data.hourly?.weather_code?.[nextHourIdx] ?? currentCode);

    const { label, rainy } = wmoCodeToVietnamese(currentCode);
    const isHeavyRainOrStorm =
      currentCode >= 80 ||
      nextCode >= 80 ||
      currentPrecip >= 1.5 ||
      nextPrecip >= 1.5 ||
      nextProb >= 65;

    const alertTime = new Date(Date.now() + 30 * 60000);
    const timeLabel = `${String(alertTime.getHours()).padStart(2, '0')}:${String(alertTime.getMinutes()).padStart(2, '0')}`;
    const deliveryHint =
      pendingDeliveriesToday > 0
        ? ` Hôm nay có ${pendingDeliveriesToday} đơn phải giao, anh nên giao sớm trước khi mưa.`
        : '';

    return {
      city: resolvedLocation,
      tempC,
      condition: rainy ? label : label,
      humidity,
      windKmh,
      isHeavyRainOrStorm,
      timeLabel,
      badgeText: `Sắp mưa to - ${timeLabel} - ${shortPlace}`,
      speechMessage: `Anh Lương ơi, khoảng 30 phút nữa ở ${shortPlace} sắp mưa to, anh nhớ mang áo mưa, che máy lại nhé.${deliveryHint}`,
    };
  } catch {
    return null;
  }
}

function trySolveOfflineMath(rawText: string): string | null {
  const pctMatch = rawText.match(/(\d+(?:[.,]\d+)?)\s*%\s*(?:của|x|\*)\s*(\d+(?:[.,]\d+)?)\s*(triệu|tr|ngàn|nghìn|k)?/i);
  if (pctMatch) {
    const pct = parseFloat(pctMatch[1].replace(',', '.'));
    let base = parseFloat(pctMatch[2].replace(',', '.'));
    const unit = (pctMatch[3] || '').toLowerCase();
    if (unit === 'triệu' || unit === 'tr') base *= 1_000_000;
    else if (unit === 'ngàn' || unit === 'nghìn' || unit === 'k') base *= 1_000;
    const val = (pct / 100) * base;
    return `${pct}% của ${base.toLocaleString('vi-VN')} là ${val.toLocaleString('vi-VN')}.`;
  }

  const exprCleaned = rawText
    .replace(/tính\s*(?:giúp|giùm|hộ|cho\s*anh)?/gi, '')
    .replace(/bao nhiêu|bằng mấy|là mấy|\?/gi, '')
    .replace(/cộng/gi, '+')
    .replace(/trừ/gi, '-')
    .replace(/nhân|x/gi, '*')
    .replace(/chia/gi, '/')
    .replace(/,/g, '.')
    .trim();

  if (/^[\d\s+\-*/().]+$/.test(exprCleaned) && /[+\-*/]/.test(exprCleaned)) {
    try {
      const result = Function(`"use strict"; return (${exprCleaned})`)() as number;
      if (typeof result === 'number' && Number.isFinite(result)) {
        const formatted = Number.isInteger(result)
          ? result.toLocaleString('vi-VN')
          : Number(result.toFixed(4)).toLocaleString('vi-VN');
        return `Kết quả phép tính ${exprCleaned} = ${formatted}.`;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function detectSemanticShoppingOffline(rawText: string): string | null {
  const lower = stripAccentsLower(rawText);
  if (
    lower.includes('tao don') ||
    lower.includes('bang gia may') ||
    lower.includes('giay da') ||
    lower.includes('day nit') ||
    lower.includes('ba lo') ||
    lower.includes('in nhiet') ||
    lower.includes('may chat') ||
    lower.includes('may dap')
  ) {
    return null;
  }
  const hasShopCue =
    lower.includes('tim mua') ||
    lower.includes('muon mua') ||
    lower.includes('can mua') ||
    lower.includes('mua o dau') ||
    lower.includes('cho nao ban') ||
    lower.includes('shopee') ||
    lower.includes('lazada') ||
    lower.includes('tiki') ||
    lower.includes('tiktok shop') ||
    /^mua\s+/i.test(lower);
  if (!hasShopCue) return null;

  return (
    rawText
      .replace(/^(?:tìm mua|muốn mua|cần mua|chỗ nào bán|mua|tìm|gợi ý mua)\s*/i, '')
      .replace(/\s*(?:trên|ở|giá rẻ|giá bao nhiêu|ở đâu).*$/i, '')
      .replace(/[?？]+$/, '')
      .trim() || 'Sản phẩm đang tìm'
  );
}

/**
 * Smart offline fallback responder (used ONLY when Gemini API is unreachable or quota-exhausted).
 * Never repeats the user's question verbatim and never forces shopping cards for general questions.
 */
export function generateOfflineAssistantReply(
  rawText: string,
  data: {
    orders: Order[];
    customers: Customer[];
    inventory: InventoryItem[];
  }
): string {
  const lower = stripAccentsLower(rawText);
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const monthPrefix = todayStr.slice(0, 7);

  const todayOrders = data.orders.filter((o) => o.createdAt.slice(0, 10) === todayStr);
  const monthOrders = data.orders.filter((o) => o.createdAt.slice(0, 7) === monthPrefix);

  const todayRevenue = todayOrders.reduce((s, o) => s + o.totalPrice, 0);
  const todayCollected = todayOrders.reduce((s, o) => s + o.depositAmount, 0);
  const todayDebt = todayOrders.reduce((s, o) => s + Math.max(0, o.remainingAmount), 0);

  const monthRevenue = monthOrders.reduce((s, o) => s + o.totalPrice, 0);
  const monthCollected = monthOrders.reduce((s, o) => s + o.depositAmount, 0);
  const monthDebt = monthOrders.reduce((s, o) => s + Math.max(0, o.remainingAmount), 0);

  const totalDebt = data.orders.reduce((s, o) => s + Math.max(0, o.remainingAmount), 0);
  const totalStock = data.inventory.reduce((s, i) => s + i.stock, 0);

  // 1. Math & percentage calculations
  const mathAns = trySolveOfflineMath(rawText);
  if (mathAns) {
    return ensureFollowUpQuestion(mathAns);
  }

  // 2. Semantic shopping reply (when offline fallback hits a shopping query)
  const shopProduct = detectSemanticShoppingOffline(rawText);
  if (shopProduct) {
    const items = buildShoppingItemsForProduct(shopProduct);
    return ensureFollowUpQuestion(
      `Gợi ý mua "${shopProduct}" cho anh Lương trên các sàn uy tín:\n` +
        items
          .slice(0, 3)
          .map((it) => `• ${it.store}: ${it.price}`)
          .join('\n')
    );
  }

  // 3. Today's sales breakdown
  if (lower.includes('may gi cho ai') || (lower.includes('hom nay') && lower.includes('cho ai'))) {
    if (todayOrders.length === 0) {
      return ensureFollowUpQuestion(`Hôm nay (${todayStr}) chưa có đơn hàng nào được tạo anh Lương nhé.`);
    }
    const details = todayOrders
      .map(
        (o, idx) =>
          `${idx + 1}. ${o.customerName} mua ${o.productName} — ${formatVND(o.totalPrice)} (Cọc: ${formatVND(o.depositAmount)}, Còn: ${formatVND(o.remainingAmount)})`
      )
      .join('\n');
    return ensureFollowUpQuestion(`Hôm nay anh bán được ${todayOrders.length} máy:\n${details}`);
  }

  if (lower.includes('thang nay') && (lower.includes('doanh thu') || lower.includes('ban duoc') || lower.includes('bao nhieu'))) {
    return ensureFollowUpQuestion(
      `Doanh thu tháng ${now.getMonth() + 1}/${now.getFullYear()}:\n• Bán được: ${monthOrders.length} máy\n• Tổng doanh thu: ${formatVND(monthRevenue)}\n• Đã thu / cọc: ${formatVND(monthCollected)}\n• Khách còn nợ: ${formatVND(monthDebt)}.`
    );
  }

  if (
    lower.includes('ban duoc') ||
    lower.includes('doanh thu') ||
    lower.includes('hom nay ban') ||
    lower.includes('bao nhieu don')
  ) {
    return ensureFollowUpQuestion(
      `Báo cáo hôm nay (${todayStr}):\n• Bán được: ${todayOrders.length} máy\n• Tổng doanh thu: ${formatVND(todayRevenue)}\n• Đã thu (cọc): ${formatVND(todayCollected)}\n• Còn nợ của hôm nay: ${formatVND(todayDebt)}\n• Tổng công nợ toàn shop: ${formatVND(totalDebt)}\n• Kho còn: ${totalStock} máy.`
    );
  }

  if (lower.includes('chua coc') || lower.includes('khong coc')) {
    const noDep = data.orders.filter((o) => o.depositAmount <= 0 && o.remainingAmount > 0);
    if (noDep.length === 0) {
      return ensureFollowUpQuestion('Hiện không có đơn nào chưa đặt cọc anh Lương nhé.');
    }
    const list = noDep
      .map((o) => `• ${o.customerName} (${o.productName}): ${formatVND(o.totalPrice)} — chưa cọc`)
      .join('\n');
    return ensureFollowUpQuestion(`Có ${noDep.length} đơn khách chưa đặt cọc:\n${list}`);
  }

  if (lower.includes('no ') || lower.includes('cong no') || lower.includes('con no') || lower.includes('chua tra')) {
    const debtOrders = data.orders.filter((o) => o.remainingAmount > 0);
    if (debtOrders.length === 0) {
      return ensureFollowUpQuestion('Hiện tại tất cả đơn hàng đã thanh toán đủ, không có công nợ tồn đọng anh Lương ạ.');
    }
    const topList = debtOrders
      .slice(0, 6)
      .map((o) => `• ${o.customerName} (${o.productName}): còn nợ ${formatVND(o.remainingAmount)}`)
      .join('\n');
    return ensureFollowUpQuestion(`Tổng công nợ hiện tại là ${formatVND(totalDebt)} từ ${debtOrders.length} đơn:\n${topList}`);
  }

  if (lower.includes('mua may lan') || lower.includes('may lan roi')) {
    const targetCustomer = data.customers.find((c) => {
      const cCore = stripAccentsLower(c.name).replace(/^(anh|chi|chu|bac|em|co)\s+/i, '');
      return cCore && lower.includes(cCore);
    });
    if (targetCustomer) {
      const matchedOrders = data.orders.filter(
        (o) =>
          stripAccentsLower(o.customerName).includes(stripAccentsLower(targetCustomer.name)) ||
          o.phone === targetCustomer.phone
      );
      const count = Math.max(targetCustomer.orderCount, matchedOrders.length);
      return ensureFollowUpQuestion(
        `Khách ${targetCustomer.name} (${targetCustomer.phone}) đã mua ${count} lần, tổng chi tiêu ${formatVND(targetCustomer.totalSpent)}, hiện còn nợ ${formatVND(targetCustomer.totalDebt)}. Máy gần nhất: ${targetCustomer.lastProduct}.`
      );
    }
    return ensureFollowUpQuestion(`Shop đang có ${data.customers.length} khách. Anh đọc rõ tên khách để em kiểm tra số lần mua nhé.`);
  }

  if (lower.includes('kho') || lower.includes('ton kho') || lower.includes('con bao nhieu may')) {
    const specificMatch = lower.match(/(?:may|kho con bao nhieu)\s+([a-z0-9\s]+)/);
    const qTerm = specificMatch?.[1]
      ?.replace(/bao nhieu|may|trong kho|con|khong/g, '')
      .trim();

    if (qTerm && qTerm.length >= 2) {
      const matchedItems = data.inventory.filter((i) => stripAccentsLower(i.name).includes(qTerm));
      if (matchedItems.length > 0) {
        const lines = matchedItems
          .map((i) => `• ${i.name}: còn ${i.stock} máy (${formatVND(i.price)})`)
          .join('\n');
        return ensureFollowUpQuestion(`Kiểm tra kho cho "${qTerm}":\n${lines}`);
      }
      return ensureFollowUpQuestion(
        `Trong kho hiện không thấy mẫu "${qTerm}". Toàn kho hiện còn ${totalStock} máy (${data.inventory.length} dòng sản phẩm).`
      );
    }

    const preview = data.inventory
      .filter((i) => i.stock > 0)
      .slice(0, 6)
      .map((i) => `• ${i.name}: ${i.stock} máy (${formatVND(i.price)})`)
      .join('\n');
    return ensureFollowUpQuestion(
      `Kho VĨ LƯƠNG BUSINESS hiện còn tổng cộng ${totalStock} máy (${data.inventory.length} dòng sản phẩm):\n${preview || 'Kho đang trống.'}`
    );
  }

  // MACHINE_CATALOG prices & combos
  if (
    lower.includes('combo') ||
    lower.includes('bang gia may') ||
    lower.includes('giay da') ||
    lower.includes('day nit') ||
    lower.includes('ba lo') ||
    lower.includes('in nhiet') ||
    lower.includes('may chat') ||
    lower.includes('may dap')
  ) {
    if (lower.includes('combo') || lower.includes('bang gia')) {
      return ensureFollowUpQuestion(suggestMachineComboOffline(rawText));
    }
    const catHits = searchMachineCatalog(rawText);
    if (catHits.length > 0) {
      return ensureFollowUpQuestion(
        `Bảng giá máy VĨ LƯƠNG BUSINESS:\n${catHits
          .map((m) => `• ${m.name}: ${formatVND(m.price)} (Bảo hành ${m.warranty}) — ${m.description}`)
          .join('\n')}`
      );
    }
    return ensureFollowUpQuestion(
      `Danh mục máy sẵn có (${MACHINE_CATALOG.length} dòng):\n${MACHINE_CATALOG.slice(0, 6)
        .map((m) => `• ${m.name}: ${formatVND(m.price)}`)
        .join('\n')}`
    );
  }

  if (lower.includes('khach hang') || lower.includes('bao nhieu khach')) {
    return ensureFollowUpQuestion(
      `Danh bạ shop hiện có ${data.customers.length} khách hàng. Anh có thể bảo "Gọi cho [tên khách]" hoặc "Nhắn Zalo cho [tên khách]" bất cứ lúc nào ạ.`
    );
  }

  if (lower.includes('may gio') || lower.includes('ngay may') || lower.includes('thu may')) {
    return ensureFollowUpQuestion(
      `Bây giờ là ${now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}, ngày ${now.toLocaleDateString('vi-VN', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' })} anh Lương nhé.`
    );
  }

  if (lower.includes('chao') || lower.includes('xin chao') || lower === 'hi' || lower === 'hello') {
    return ensureFollowUpQuestion(
      `Chào anh Trần Vĩ Lương! Em là trợ lý thông minh của VĨ LƯƠNG BUSINESS. Em có thể trả lời mọi câu hỏi về thời tiết, mua sắm, kiến thức, toán học, dịch thuật, viết bài, cũng như tạo đơn hàng, kiểm kho (${totalStock} máy), đọc thông báo và gọi/nhắn Zalo cho khách.`
    );
  }

  // Honest general-knowledge guess prefix when offline fallback has no exact Gemini connection
  return ensureFollowUpQuestion(
    `Em chưa chắc, để em đoán dựa trên dữ liệu và kiến thức hiện có khi đang ngoại tuyến: Nếu anh cần thông tin chuyên sâu về viết bài, dịch thuật hoặc giải thích chi tiết chủ đề này, anh hãy kiểm tra kết nối mạng / API Key để Gemini phân tích đầy đủ hơn. Trong lúc chờ mạng, anh cũng có thể hỏi em về thời tiết các tỉnh, tính toán nhanh, giá máy sản xuất, tìm nơi mua sắm hoặc lên đơn hàng trực tiếp ạ.`
  );
}

export function buildPlaceCardsFromQuery(
  query: string,
  places?: Array<{ title: string; uri: string }>
): AssistantPlaceCard[] {
  if (places && places.length > 0) {
    return places.slice(0, 5).map((p, idx) => ({
      name: p.title,
      rating: (4.6 - idx * 0.1).toFixed(1),
      reviews: `${180 + idx * 75} đánh giá`,
      status: 'Đang mở cửa · Đóng cửa lúc 23:30',
      address: query.toLowerCase().includes('bình tân')
        ? 'Quận Bình Tân, TP. Hồ Chí Minh'
        : 'TP. Hồ Chí Minh',
      image: '/src/assets/images/vl_business_logo_1796476701706.jpg',
      phone: '0909123456',
      website: p.uri,
      directionsQuery: `${p.title} ${query}`,
    }));
  }

  return [
    {
      name: `Quán Ốc Gió — ${query.includes('Bình Tân') ? 'Bình Tân' : 'Khu vực gần bạn'}`,
      rating: '4.7',
      reviews: '428 đánh giá',
      status: 'Đang mở cửa · Tới 00:00',
      address: 'Đường Tên Lửa, Bình Trị Đông B, Bình Tân, TP.HCM',
      image: '/src/assets/images/vl_business_logo_1796476701706.jpg',
      phone: '0908334455',
      website: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent('Ốc Gió Bình Tân')}`,
      directionsQuery: 'Ốc Gió Bình Tân TP.HCM',
    },
    {
      name: 'Dê Tươi Bình Long',
      rating: '4.6',
      reviews: '312 đánh giá',
      status: 'Đang mở cửa · Tới 23:30',
      address: '215 Bình Long, Bình Hưng Hòa A, Bình Tân, TP.HCM',
      image: '/src/assets/images/vl_business_logo_1796476701706.jpg',
      phone: '0909778899',
      website: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent('Dê Tươi Bình Long Bình Tân')}`,
      directionsQuery: 'Dê Tươi Bình Long Bình Tân TP.HCM',
    },
    {
      name: 'Lẩu & Nướng Tên Lửa',
      rating: '4.5',
      reviews: '264 đánh giá',
      status: 'Đang mở cửa · Tới 23:00',
      address: '88 Đường số 7, Bình Trị Đông B, Bình Tân, TP.HCM',
      image: '/src/assets/images/vl_business_logo_1796476701706.jpg',
      phone: '0918445566',
      website: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`,
      directionsQuery: `Lẩu Nướng Đường số 7 Bình Tân`,
    },
  ];
}
