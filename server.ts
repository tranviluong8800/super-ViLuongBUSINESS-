import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);

// Track server-configured Gemini API keys (GEMINI_API_KEY, GEMINI_API_KEY_2, GEMINI_API_KEY_3, or comma-separated)
const DAILY_ESTIMATE_PER_KEY = 50;
const keyUsageMap = new Map<string, { used: number; cooldownUntil: number }>();

function getConfiguredApiKeys(): string[] {
  const rawList = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
  ]
    .filter((v): v is string => Boolean(v && v.trim()))
    .flatMap((v) => v.split(',').map((s) => s.trim()))
    .filter((v) => v.length > 8 && !v.startsWith('MY_GEMINI'));

  return Array.from(new Set(rawList));
}

function isQuotaOrRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const lower = msg.toLowerCase();
  return (
    lower.includes('429') ||
    lower.includes('quota') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key expired') ||
    lower.includes('permission_denied') ||
    lower.includes('403') ||
    lower.includes('400')
  );
}

function getKeyStatusSnapshot() {
  const keys = getConfiguredApiKeys();
  const now = Date.now();
  let activeKeyIndex = -1;
  let totalRemaining = 0;
  let exhaustedCount = 0;

  keys.forEach((k, idx) => {
    const state = keyUsageMap.get(k) || { used: 0, cooldownUntil: 0 };
    if (state.cooldownUntil > now) {
      exhaustedCount += 1;
    } else {
      if (activeKeyIndex === -1) activeKeyIndex = idx;
      totalRemaining += Math.max(0, DAILY_ESTIMATE_PER_KEY - state.used);
    }
  });

  const allExhausted = keys.length === 0 || exhaustedCount >= keys.length;
  return {
    totalKeys: keys.length,
    activeKeyIndex: activeKeyIndex >= 0 ? activeKeyIndex + 1 : 0,
    exhaustedCount,
    estimatedRemaining: totalRemaining,
    mode: allExhausted ? ('offline' as const) : ('online' as const),
  };
}

function createClientForKey(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function runWithKeyRotation<T>(
  task: (ai: GoogleGenAI) => Promise<T>
): Promise<{ result: T; keyIndex: number }> {
  const keys = getConfiguredApiKeys();
  if (keys.length === 0) {
    throw new Error('NO_API_KEY');
  }

  const now = Date.now();
  const ordered = keys
    .map((key, idx) => ({ key, idx, state: keyUsageMap.get(key) || { used: 0, cooldownUntil: 0 } }))
    .sort((a, b) => Number(a.state.cooldownUntil > now) - Number(b.state.cooldownUntil > now));

  let lastErr: unknown;
  const activeItems = ordered.filter((item) => item.state.cooldownUntil <= now);
  if (activeItems.length === 0) {
    throw new Error('QUOTA_EXHAUSTED');
  }

  let attempts = 0;
  let cursor = 0;
  const maxAttempts = Math.max(3, activeItems.length);
  while (attempts < maxAttempts && activeItems.length > 0) {
    const item = activeItems[cursor % activeItems.length];
    attempts += 1;
    cursor += 1;
    try {
      const ai = createClientForKey(item.key);
      const result = await task(ai);
      const prev = keyUsageMap.get(item.key) || { used: 0, cooldownUntil: 0 };
      keyUsageMap.set(item.key, { used: prev.used + 1, cooldownUntil: 0 });
      return { result, keyIndex: item.idx + 1 };
    } catch (err) {
      lastErr = err;
      if (isQuotaOrRateLimitError(err)) {
        // Put exhausted key into 15-minute cooldown and try next backup key
        keyUsageMap.set(item.key, {
          used: DAILY_ESTIMATE_PER_KEY,
          cooldownUntil: now + 15 * 60 * 1000,
        });
        const rmIdx = activeItems.findIndex((x) => x.key === item.key);
        if (rmIdx >= 0) {
          activeItems.splice(rmIdx, 1);
          cursor = 0;
        }
        continue;
      }
      // Retry transient/timeout errors up to 3 attempts total before throwing
      if (attempts < 3) {
        continue;
      }
      throw err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('QUOTA_EXHAUSTED');
}

function mapWmoWeatherCodeVN(code: number): { condition: string; isRainy: boolean } {
  if (code === 0) return { condition: 'Trời quang, nắng đẹp', isRainy: false };
  if (code >= 1 && code <= 3) return { condition: 'Ít mây, nắng dịu', isRainy: false };
  if (code === 45 || code === 48) return { condition: 'Trời nhiều sương nhẹ', isRainy: false };
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) {
    return { condition: 'Có mưa rào rải rác', isRainy: true };
  }
  if (code >= 95) return { condition: 'Có mưa rào kèm giông', isRainy: true };
  return { condition: 'Nhiều mây, dịu mát', isRainy: false };
}

async function geocodeVietnamCity(
  cityName: string
): Promise<{ name: string; latitude: number; longitude: number } | null> {
  try {
    const q = cityName.trim();
    if (!q) return null;
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&language=vi&format=json`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      results?: Array<{ name?: string; latitude?: number; longitude?: number }>;
    };
    const hit = json.results?.[0];
    if (hit && typeof hit.latitude === 'number' && typeof hit.longitude === 'number') {
      return {
        name: hit.name || q,
        latitude: hit.latitude,
        longitude: hit.longitude,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchOpenMeteoWeather(
  city = 'Quận Bình Tân, TP. Hồ Chí Minh',
  latitude = 10.7626,
  longitude = 106.6022,
  askTonight = false
) {
  const isHcm =
    /ho chi minh|hcm|sai gon|binh tan|tp\.?\s*hcm/i.test(
      city.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    );

  if (isHcm && askTonight) {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(latitude))}` +
      `&longitude=${encodeURIComponent(String(longitude))}` +
      `&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,precipitation` +
      `&hourly=precipitation_probability,weather_code,temperature_2m&forecast_days=1&timezone=Asia%2FHo_Chi_Minh`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) {
      throw new Error('WEATHER_FETCH_FAILED');
    }
    const json = (await resp.json()) as {
      current?: {
        temperature_2m?: number;
        relative_humidity_2m?: number;
        wind_speed_10m?: number;
      };
      hourly?: {
        temperature_2m?: number[];
        precipitation_probability?: number[];
        weather_code?: number[];
      };
    };
    const eveningTemp = Math.round(
      json.hourly?.temperature_2m?.[20] ?? json.current?.temperature_2m ?? 28
    );
    const eveningProb = Number(json.hourly?.precipitation_probability?.[20] ?? 0);
    const eveningCode = Number(json.hourly?.weather_code?.[20] ?? 0);
    const humidity = Math.round(json.current?.relative_humidity_2m ?? 75);
    const windKmh = Math.round(json.current?.wind_speed_10m ?? 10);
    const { condition, isRainy } = mapWmoWeatherCodeVN(eveningCode);
    return {
      city: 'TP. Hồ Chí Minh',
      tempC: eveningTemp,
      condition,
      humidity,
      windKmh,
      willRainSoon: isRainy || eveningProb >= 50,
      summary: `Thời tiết ở TP. Hồ Chí Minh tối nay ${isRainy ? condition.toLowerCase() : 'không mưa, trời quang'}, khoảng ${eveningTemp} độ, khả năng mưa ${eveningProb}%. Anh cần gì nữa không?`,
    };
  }

  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(latitude))}` +
    `&longitude=${encodeURIComponent(String(longitude))}` +
    `&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,precipitation` +
    `&hourly=precipitation_probability,weather_code&forecast_days=1&timezone=Asia%2FHo_Chi_Minh`;

  const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) {
    throw new Error('WEATHER_FETCH_FAILED');
  }
  const json = (await resp.json()) as {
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

  const tempC = Math.round(json.current?.temperature_2m ?? 31);
  const humidity = Math.round(json.current?.relative_humidity_2m ?? 74);
  const windKmh = Math.round(json.current?.wind_speed_10m ?? 11);
  const code = Number(json.current?.weather_code ?? 2);
  const { condition, isRainy } = mapWmoWeatherCodeVN(code);
  const nextRainProb = json.hourly?.precipitation_probability?.[1] ?? 15;
  const willRainSoon = isRainy || nextRainProb >= 60 || (json.current?.precipitation ?? 0) > 0.2;

  const summary = `Thời tiết ở ${city}: ${condition}, nhiệt độ ${tempC} độ, độ ẩm ${humidity}%, gió ${windKmh} km/h, khả năng mưa ${nextRainProb}%. ${
    willRainSoon
      ? 'Anh nhớ mang áo mưa khi ra ngoài nhé.'
      : 'Trời khá thuận lợi cho công việc và giao hàng.'
  } Anh cần gì nữa không?`;

  return {
    city,
    tempC,
    condition,
    humidity,
    windKmh,
    willRainSoon,
    summary,
  };
}

interface BackupProviderConfig {
  id: string;
  index: number;
  name: string;
  tier: string;
  envVar: string;
  keyPortalUrl: string;
  endpoint: string;
  model: string;
  format: 'gemini' | 'openai' | 'cohere';
}

const AI_PROVIDERS: BackupProviderConfig[] = [
  {
    id: 'gemini',
    index: 1,
    name: 'Google Gemini',
    tier: 'Free Tier',
    envVar: 'GEMINI_API_KEY',
    keyPortalUrl: 'https://aistudio.google.com/apikey',
    endpoint: 'gemini-sdk',
    model: 'gemini-4-hydrogen',
    format: 'gemini',
  },
  {
    id: 'groq',
    index: 2,
    name: 'Groq Free',
    tier: 'Free Tier',
    envVar: 'GROQ_API_KEY',
    keyPortalUrl: 'https://console.groq.com/keys',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'llama-3.3-70b-versatile',
    format: 'openai',
  },
  {
    id: 'openrouter',
    index: 3,
    name: 'OpenRouter Free',
    tier: 'Free Tier',
    envVar: 'OPENROUTER_API_KEY',
    keyPortalUrl: 'https://openrouter.ai/keys',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'meta-llama/llama-3.3-70b-instruct:free',
    format: 'openai',
  },
  {
    id: 'huggingface',
    index: 4,
    name: 'Hugging Face',
    tier: 'Free Tier',
    envVar: 'HUGGINGFACE_API_KEY',
    keyPortalUrl: 'https://huggingface.co/settings/tokens',
    endpoint: 'https://router.huggingface.co/v1/chat/completions',
    model: 'Qwen/Qwen2.5-72B-Instruct',
    format: 'openai',
  },
  {
    id: 'cohere',
    index: 5,
    name: 'Cohere Trial',
    tier: 'Trial',
    envVar: 'COHERE_API_KEY',
    keyPortalUrl: 'https://dashboard.cohere.com/api-keys',
    endpoint: 'https://api.cohere.com/v2/chat',
    model: 'command-r-plus-08-2024',
    format: 'cohere',
  },
  {
    id: 'mistral',
    index: 6,
    name: 'Mistral Free',
    tier: 'Free Tier',
    envVar: 'MISTRAL_API_KEY',
    keyPortalUrl: 'https://console.mistral.ai/api-keys',
    endpoint: 'https://api.mistral.ai/v1/chat/completions',
    model: 'mistral-small-latest',
    format: 'openai',
  },
  {
    id: 'together',
    index: 7,
    name: 'Together Free',
    tier: 'Free Credit',
    envVar: 'TOGETHER_API_KEY',
    keyPortalUrl: 'https://api.together.xyz/settings/api-keys',
    endpoint: 'https://api.together.xyz/v1/chat/completions',
    model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo-Free',
    format: 'openai',
  },
];

function getProviderKey(provider: BackupProviderConfig): string {
  if (provider.id === 'gemini') {
    return getConfiguredApiKeys()[0] || '';
  }
  const val = (process.env[provider.envVar] || '').trim();
  return val.length > 8 ? val : '';
}

async function callBackupProviderText(
  provider: BackupProviderConfig,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  const apiKey = getProviderKey(provider);
  if (!apiKey) {
    throw new Error(`MISSING_${provider.envVar}`);
  }

  if (provider.format === 'cohere') {
    const resp = await fetch(provider.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) throw new Error(`HTTP_${resp.status}`);
    const json = (await resp.json()) as {
      message?: { content?: Array<{ text?: string }> };
    };
    const text = json.message?.content?.map((c) => c.text || '').join('') || '';
    if (!text.trim()) throw new Error('EMPTY_RESPONSE');
    return text.trim();
  }

  const resp = await fetch(provider.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: provider.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.4,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`HTTP_${resp.status}`);
  const json = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = json.choices?.[0]?.message?.content || '';
  if (!text.trim()) throw new Error('EMPTY_RESPONSE');
  return text.trim();
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  app.get('/api/ai/providers', (_req, res) => {
    const list = AI_PROVIDERS.map((p) => ({
      id: p.id,
      index: p.index,
      name: p.name,
      tier: p.tier,
      envVar: p.envVar,
      keyPortalUrl: p.keyPortalUrl,
      configured: Boolean(getProviderKey(p)),
      model: p.model,
    }));
    return res.json({ ok: true, providers: list });
  });

  app.post('/api/ai/providers/:id/test', async (req, res) => {
    const provider = AI_PROVIDERS.find((p) => p.id === req.params.id);
    if (!provider) {
      return res.status(404).json({ ok: false, message: 'Không tìm thấy nhà cung cấp AI.' });
    }
    const apiKey = getProviderKey(provider);
    if (!apiKey) {
      return res.json({
        ok: false,
        configured: false,
        message: `Chưa cấu hình ${provider.envVar} trong Secrets.`,
      });
    }
    try {
      if (provider.format === 'gemini') {
        await runWithKeyRotation((ai) =>
          ai.models.generateContent({
            model: provider.model,
            contents: 'Trả lời 2 chữ: Sẵn sàng',
          })
        );
      } else {
        await callBackupProviderText(
          provider,
          'Trả lời ngắn gọn bằng tiếng Việt.',
          'Trả lời đúng 2 chữ: Sẵn sàng'
        );
      }
      return res.json({
        ok: true,
        configured: true,
        message: `${provider.name} kết nối thành công!`,
      });
    } catch {
      return res.json({
        ok: false,
        configured: true,
        message: `${provider.name} hiện không phản hồi hoặc key hết hạn.`,
      });
    }
  });

  app.get('/api/ai/health', async (req, res) => {
    if (String(req.query.reset || '') === '1') {
      keyUsageMap.clear();
    }
    const snap = getKeyStatusSnapshot();
    if (snap.totalKeys === 0) {
      return res.json({
        ok: false,
        status: 'missing_key',
        ...snap,
        message: 'Chưa cấu hình GEMINI_API_KEY trong Secrets — đang chạy chế độ Offline.',
      });
    }
    if (snap.mode === 'offline') {
      return res.json({
        ok: false,
        status: 'quota_exceeded',
        ...snap,
        message: 'Tất cả API Key đã hết lượt tạm thời — đang dùng chế độ Offline.',
      });
    }
    try {
      const { keyIndex } = await runWithKeyRotation((ai) =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: 'Trả lời đúng 2 chữ: Sẵn sàng',
        })
      );
      const after = getKeyStatusSnapshot();
      return res.json({
        ok: true,
        status: 'ready',
        model: 'gemini-4-hydrogen',
        ...after,
        activeKeyIndex: keyIndex,
        message: `Kết nối AI Online (Key #${keyIndex}/${after.totalKeys} · Còn ~${after.estimatedRemaining} lượt)`,
      });
    } catch (err: unknown) {
      const after = getKeyStatusSnapshot();
      const quotaOut = isQuotaOrRateLimitError(err);
      return res.json({
        ok: false,
        status: quotaOut ? 'quota_exceeded' : 'offline',
        ...after,
        mode: 'offline',
        message: quotaOut
          ? 'API Key hiện hết lượt (429) — Trợ lý vẫn trả lời bằng chế độ Offline.'
          : 'Kết nối AI tạm gián đoạn — Trợ lý đang dùng chế độ Offline.',
      });
    }
  });

  app.post('/api/ai/parse-order', async (req, res) => {
    const { text, imageBase64, mimeType, preferredProvider } = req.body as {
      text?: string;
      imageBase64?: string;
      mimeType?: string;
      preferredProvider?: string;
    };

    if (!text && !imageBase64) {
      return res.status(400).json({ error: 'Vui lòng nhập nội dung hoặc tải ảnh đơn hàng.' });
    }

    const extractJsonObject = (raw: string): Record<string, unknown> => {
      const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      const slice =
        firstBrace >= 0 && lastBrace > firstBrace
          ? cleaned.slice(firstBrace, lastBrace + 1)
          : cleaned;
      return JSON.parse(slice) as Record<string, unknown>;
    };

    const tryBackupTextProviders = async (onlyProviderId?: string): Promise<Record<string, unknown> | null> => {
      if (imageBase64 || !text?.trim()) return null;
      const candidates = onlyProviderId
        ? AI_PROVIDERS.filter((p) => p.id === onlyProviderId && p.id !== 'gemini')
        : AI_PROVIDERS.filter((p) => p.id !== 'gemini');
      const sysPrompt =
        'Bạn là API trích xuất đơn hàng cho VĨ LƯƠNG BUSINESS. CHỈ trả về duy nhất 1 JSON object hợp lệ (không markdown) với các khóa: customerName, phone, address, productName, totalPrice (số nguyên VND), depositAmount (số nguyên VND), shippingFee (số nguyên VND), paymentType ("cash" hoặc "transfer"), bankName, warranty, notes.';
      const userPrompt = `Phân tích đơn hàng sau thành JSON:\n${text}`;
      for (const provider of candidates) {
        if (!getProviderKey(provider)) continue;
        try {
          const rawReply = await callBackupProviderText(provider, sysPrompt, userPrompt);
          return extractJsonObject(rawReply);
        } catch {
          // Try next configured provider
        }
      }
      return null;
    };

    try {
      if (preferredProvider && preferredProvider !== 'gemini' && !imageBase64) {
        const chosenParsed = await tryBackupTextProviders(preferredProvider);
        if (chosenParsed) {
          return res.json({ ok: true, provider: preferredProvider, order: chosenParsed });
        }
      }

      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

      if (imageBase64) {
        parts.push({
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: imageBase64.replace(/^data:[^;]+;base64,/, ''),
          },
        });
      }

      parts.push({
        text: `Bạn là trợ lý trích xuất đơn hàng cho cửa hàng VĨ LƯƠNG BUSINESS.
Hãy phân tích văn bản hoặc hình ảnh sau để điền form tạo đơn hàng tiếng Việt.
Quy đổi giá tiền sang số nguyên VNĐ (ví dụ: 5tr = 5000000, 12tr5 = 12500000, 500k = 500000).
Nội dung cần phân tích:
${text || '(Trích xuất từ hình ảnh đính kèm)'}`,
      });

      const { result: response } = await runWithKeyRotation((ai) =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: { parts },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                customerName: { type: Type.STRING, description: 'Tên khách hàng' },
                phone: { type: Type.STRING, description: 'Số điện thoại Việt Nam' },
                address: { type: Type.STRING, description: 'Địa chỉ giao hàng' },
                productName: { type: Type.STRING, description: 'Tên máy hoặc sản phẩm' },
                totalPrice: { type: Type.NUMBER, description: 'Tổng giá bán bằng VNĐ (số nguyên)' },
                depositAmount: { type: Type.NUMBER, description: 'Tiền cọc bằng VNĐ (số nguyên, 0 nếu không có)' },
                shippingFee: { type: Type.NUMBER, description: 'Phí vận chuyển VNĐ (số nguyên, 0 nếu miễn phí)' },
                paymentType: { type: Type.STRING, description: 'cash hoặc transfer' },
                bankName: { type: Type.STRING, description: 'Tên ngân hàng nếu có' },
                warranty: { type: Type.STRING, description: 'Thời gian bảo hành nếu có' },
                notes: { type: Type.STRING, description: 'Ghi chú thêm hoặc tình trạng máy' },
              },
            },
          },
        })
      );

      const parsed = JSON.parse((response.text ?? '{}').trim());
      return res.json({ ok: true, provider: 'gemini', order: parsed });
    } catch (err: unknown) {
      const backupParsed = await tryBackupTextProviders();
      if (backupParsed) {
        return res.json({ ok: true, provider: 'backup', order: backupParsed });
      }

      const quotaOut = isQuotaOrRateLimitError(err);
      return res.status(quotaOut ? 429 : 500).json({
        ok: false,
        quotaExhausted: quotaOut,
        error: quotaOut
          ? 'Trợ lý AI đang hết lượt tạm thời. Anh có thể nhập thông tin đơn trực tiếp hoặc đổi API Key trong Secrets.'
          : 'Không thể phân tích đơn hàng lúc này, anh vui lòng thử lại hoặc nhập thủ công.',
      });
    }
  });

  app.post('/api/ai/assistant', async (req, res) => {
    const snapBefore = getKeyStatusSnapshot();
    try {
      const { message, preferredProvider, history = [], context, latLng } = req.body as {
        message: string;
        preferredProvider?: string;
        history?: Array<{ role: 'user' | 'assistant'; text: string }>;
        context?: {
          totalRevenueToday?: number;
          totalDebt?: number;
          stockCount?: number;
          customers?: Array<{ name: string; phone: string }>;
        };
        latLng?: { latitude: number; longitude: number };
      };

      if (!message?.trim()) {
        return res.status(400).json({ ok: false, error: 'Tin nhắn trống.' });
      }

      const customerList = (context?.customers ?? [])
        .slice(0, 30)
        .map((c) => `${c.name} (${c.phone})`)
        .join(', ');

      const conversationContext = history
        .slice(-6)
        .map((h) => `${h.role === 'user' ? 'Anh Lương' : 'Trợ lý'}: ${h.text}`)
        .join('\n');

      if (preferredProvider && preferredProvider !== 'gemini') {
        const chosen = AI_PROVIDERS.find((p) => p.id === preferredProvider);
        if (chosen && getProviderKey(chosen)) {
          try {
            let replyText = await callBackupProviderText(
              chosen,
              'Bạn là Trợ lý AI tiếng Việt cho chủ shop Trần Vĩ Lương (VĨ LƯƠNG BUSINESS). Trả lời rõ ràng, tự nhiên và kết thúc bằng: Anh cần gì nữa không?',
              `${conversationContext ? `${conversationContext}\n` : ''}Câu hỏi: ${message}`
            );
            if (!replyText.toLowerCase().includes('anh cần gì nữa không')) {
              replyText = `${replyText}\n\nAnh cần gì nữa không?`;
            }
            return res.json({
              ok: true,
              provider: chosen.id,
              reply: replyText,
              statusInfo: getKeyStatusSnapshot(),
              action: { type: 'chat' },
            });
          } catch {
            // Fall through to Gemini rotation
          }
        }
      }

      const { result: response } = await runWithKeyRotation((ai) =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `${conversationContext ? `Lịch sử trò chuyện:\n${conversationContext}\n\n` : ''}Câu hỏi mới của anh Trần Vĩ Lương: "${message}"`,
          config: {
            systemInstruction: `Bạn là Trợ lý AI thông minh, am hiểu sâu rộng giống như Gemini cho chủ shop Trần Vĩ Lương (VĨ LƯƠNG BUSINESS — chuyên máy làm giày da, dây nịt, ba lô, máy chặt, máy dập, máy in nhiệt & thiết bị điện tử).

NGUYÊN TẮC BẮT BUỘC:
1. Hiểu Ý NGHĨA câu hỏi tự nhiên, KHÔNG phụ thuộc từ khóa cứng:
   - Ví dụ: "tối nay có mưa không", "chiều nay ra đường có ướt không" -> actionType = "weather_query" (trích xuất cityName nếu có, mặc định "TP. Hồ Chí Minh").
   - Ví dụ: "tìm mua giày", "muốn kiếm cái máy khoan", "nên mua nồi chiên ở đâu" -> actionType = "shopping", gợi ý cụ thể Shopee, Lazada, Tiki kèm giá tham khảo (VNĐ) và đặt productQuery = tên món đồ gọn gàng.
   - Ví dụ hỏi kiến thức, toán học, giải thích, viết văn/quảng cáo, dịch thuật, giá máy, tư vấn kinh doanh -> actionType = "chat", trả lời ĐẦY ĐỦ, CHI TIẾT, RÕ RÀNG (tuyệt đối không chỉ đáp 1 câu cộc lốc rồi im).
   - Nếu không chắc thông tin nào, hãy bắt đầu bằng: "Em chưa chắc, để em đoán..." rồi trả lời hữu ích bằng kiến thức chung.
   - TUYỆT ĐỐI KHÔNG lặp lại nguyên văn câu hỏi của người dùng và KHÔNG tự ý gợi ý mua sắm khi người dùng không hỏi mua sắm.
   - Kết thúc MỌI câu trả lời (trừ lúc mở nhạc) bằng câu: "Anh cần gì nữa không?"
2. Dữ liệu thực tế hiện tại của shop:
   - Doanh thu hôm nay: ${context?.totalRevenueToday ?? 0} đ
   - Công nợ khách hàng: ${context?.totalDebt ?? 0} đ
   - Máy trong kho: ${context?.stockCount ?? 0} máy
   - Danh bạ khách hàng: ${customerList || 'Chưa có'}
3. Phân loại actionType vào 1 trong các giá trị:
   - "weather_query" (kèm cityName, askTonight true/false)
   - "shopping" (kèm productQuery — luôn gợi ý Shopee, Lazada, Tiki kèm giá tham khảo trong reply)
   - "play_music" (songTitle, artist)
   - "call_contact" (contactName, phone)
   - "send_message" (contactName, phone, messageText)
   - "open_app" (appName)
   - "read_notifications"
   - "create_order"
   - "search_web" (khi cần tìm quán ăn / bản đồ địa điểm cụ thể quanh khu vực; kèm searchQuery)
   - "chat" (toán học, kiến thức, viết bài, dịch, tư vấn, giá máy, trò chuyện)`,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                reply: { type: Type.STRING, description: 'Câu trả lời tiếng Việt tự nhiên, thông minh, đầy đủ và luôn kết thúc bằng: Anh cần gì nữa không?' },
                actionType: {
                  type: Type.STRING,
                  description:
                    'weather_query | shopping | play_music | call_contact | send_message | open_app | read_notifications | create_order | search_web | chat',
                },
                cityName: { type: Type.STRING },
                askTonight: { type: Type.BOOLEAN },
                productQuery: { type: Type.STRING },
                songTitle: { type: Type.STRING },
                artist: { type: Type.STRING },
                contactName: { type: Type.STRING },
                phone: { type: Type.STRING },
                messageText: { type: Type.STRING },
                appName: { type: Type.STRING },
                searchQuery: { type: Type.STRING },
              },
              required: ['reply', 'actionType'],
            },
          },
        })
      );

      const data = JSON.parse((response.text ?? '{}').trim());

      if (data.actionType === 'weather_query') {
        const requestedCity = (data.cityName || 'TP. Hồ Chí Minh').trim();
        const isTonight = Boolean(data.askTonight) || /tối nay|toi nay|đêm nay|dem nay/i.test(message);
        let lat = latLng?.latitude ?? 10.7626;
        let lon = latLng?.longitude ?? 106.6022;
        let resolvedName = requestedCity;

        if (!/ho chi minh|hcm|sai gon|binh tan/i.test(requestedCity.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))) {
          const geo = await geocodeVietnamCity(requestedCity);
          if (geo) {
            lat = geo.latitude;
            lon = geo.longitude;
            resolvedName = geo.name;
          }
        }

        const w = await fetchOpenMeteoWeather(resolvedName, lat, lon, isTonight);
        return res.json({
          ok: true,
          reply: w.summary,
          statusInfo: getKeyStatusSnapshot(),
          action: { type: 'weather_check', city: w.city },
        });
      }

      if (data.actionType === 'search_web') {
        const searchQuery = data.searchQuery || message;
        try {
          const { result: mapsResponse } = await runWithKeyRotation((ai) =>
            ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: `Người dùng Trần Vĩ Lương hỏi: "${message}". Hãy trả lời tự nhiên bằng tiếng Việt, gợi ý địa điểm cụ thể kèm địa chỉ rõ ràng và hỏi thêm "Anh cần gì nữa không?".`,
              config: {
                tools: [{ googleMaps: {} }],
                ...(latLng
                  ? {
                      toolConfig: {
                        retrievalConfig: {
                          latLng: {
                            latitude: latLng.latitude,
                            longitude: latLng.longitude,
                          },
                        },
                      },
                    }
                  : {}),
              },
            })
          );
          const chunks = mapsResponse.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
          const places = chunks
            .filter((c: { maps?: { uri?: string; title?: string } }) => c.maps?.uri)
            .map((c: { maps?: { uri?: string; title?: string } }) => ({
              title: c.maps?.title || 'Xem trên Google Maps',
              uri: c.maps?.uri || '',
            }));

          return res.json({
            ok: true,
            reply: mapsResponse.text || data.reply || 'Em đã tìm thấy các địa điểm phù hợp. Anh cần gì nữa không?',
            statusInfo: getKeyStatusSnapshot(),
            action: {
              type: 'web_embed',
              query: searchQuery,
              places,
            },
          });
        } catch {
          // Return initial reply cleanly
        }
      }

      let finalReply: string = (data.reply || '').trim() || 'Dạ em nghe đây anh Lương. Anh cần gì nữa không?';
      if (data.actionType !== 'play_music' && !finalReply.toLowerCase().includes('anh cần gì nữa không')) {
        finalReply = `${finalReply}\n\nAnh cần gì nữa không?`;
      }

      return res.json({
        ok: true,
        reply: finalReply,
        statusInfo: getKeyStatusSnapshot(),
        action: {
          type: data.actionType || 'chat',
          productQuery: data.productQuery,
          songTitle: data.songTitle,
          artist: data.artist,
          contactName: data.contactName,
          phone: data.phone,
          messageText: data.messageText,
          appName: data.appName,
          query: data.searchQuery,
        },
      });
    } catch (err: unknown) {
      // Attempt server-side free-tier backup providers before falling back to offline
      const { message, history = [] } = req.body as {
        message?: string;
        history?: Array<{ role: 'user' | 'assistant'; text: string }>;
      };
      const conversationText = history
        .slice(-4)
        .map((h) => `${h.role === 'user' ? 'Anh Lương' : 'Trợ lý'}: ${h.text}`)
        .join('\n');
      const fallbackSys =
        'Bạn là Trợ lý AI tiếng Việt cho chủ shop Trần Vĩ Lương (VĨ LƯƠNG BUSINESS). Trả lời rõ ràng, ngắn gọn, tự nhiên và kết thúc bằng: Anh cần gì nữa không?';
      const fallbackUser = `${conversationText ? `${conversationText}\n` : ''}Câu hỏi: ${message || ''}`;

      for (const provider of AI_PROVIDERS.filter((p) => p.id !== 'gemini')) {
        if (!getProviderKey(provider)) continue;
        try {
          let replyText = await callBackupProviderText(provider, fallbackSys, fallbackUser);
          if (!replyText.toLowerCase().includes('anh cần gì nữa không')) {
            replyText = `${replyText}\n\nAnh cần gì nữa không?`;
          }
          return res.json({
            ok: true,
            provider: provider.id,
            reply: replyText,
            statusInfo: getKeyStatusSnapshot(),
            action: { type: 'chat' },
          });
        } catch {
          // Continue to next backup provider
        }
      }

      const snapAfter = getKeyStatusSnapshot();
      const quotaOut = isQuotaOrRateLimitError(err) || snapAfter.totalKeys === 0;
      return res.json({
        ok: false,
        offlineFallback: true,
        quotaExhausted: quotaOut,
        statusInfo: snapAfter,
        friendlyMessage:
          'Xin lỗi anh Lương, trợ lý đang chuyển sang chế độ offline thông minh để trả lời anh nhé.',
      });
    }
  });

  app.post('/api/ai/weather-alert', async (req, res) => {
    const { city = 'Quận Bình Tân, TP. Hồ Chí Minh', latitude, longitude } = req.body as {
      city?: string;
      latitude?: number;
      longitude?: number;
    };

    try {
      // Prefer fast, free, quota-free Open-Meteo real weather data first!
      const liveWeather = await fetchOpenMeteoWeather(city, latitude, longitude);
      return res.json({
        ok: true,
        source: 'open-meteo',
        weather: liveWeather,
      });
    } catch {
      // Fallback to Gemini search only if Open-Meteo was unreachable
      try {
        const locDesc = latitude && longitude ? `tọa độ (${latitude.toFixed(4)}, ${longitude.toFixed(4)}) - ${city}` : city;
        const { result: searchResp } = await runWithKeyRotation((ai) =>
          ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: `Tìm thông tin thời tiết hiện tại tại ${locDesc}. Trả lời ngắn gọn gồm nhiệt độ C và tình trạng trời.`,
            config: {
              tools: [{ googleSearch: {} }],
            },
          })
        );
        return res.json({
          ok: true,
          source: 'gemini',
          weather: {
            city,
            tempC: 31,
            condition: 'Nhiều mây',
            humidity: 75,
            windKmh: 12,
            willRainSoon: /mưa/i.test(searchResp.text || ''),
            summary: searchResp.text || `Thời tiết tại ${city}: Nhiều mây, 31°C.`,
          },
        });
      } catch {
        return res.status(503).json({
          ok: false,
          error: 'Không lấy được dữ liệu thời tiết thực tế từ máy chủ. Anh kiểm tra lại kết nối mạng nhé.',
        });
      }
    }
  });

  app.get('/api/youtube/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const apiKey = String(req.query.key || process.env.YOUTUBE_API_KEY || '').trim();
    if (!q) {
      return res.status(400).json({ ok: false, error: 'Thiếu từ khóa tìm bài hát' });
    }

    if (apiKey) {
      try {
        const ytUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=1&q=${encodeURIComponent(
          q
        )}&key=${encodeURIComponent(apiKey)}`;
        const upstream = await fetch(ytUrl, { signal: AbortSignal.timeout(15000) });
        if (upstream.ok) {
          const data = (await upstream.json()) as {
            items?: Array<{ id?: { videoId?: string }; snippet?: { title?: string } }>;
          };
          const first = data.items?.[0];
          if (first?.id?.videoId) {
            return res.json({
              ok: true,
              videoId: first.id.videoId,
              title: first.snippet?.title || q,
            });
          }
        }
      } catch {
        // Fall through to HTML search extractor
      }
    }

    try {
      const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
      const upstream = await fetch(searchUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(15000),
      });
      if (upstream.ok) {
        const html = await upstream.text();
        const match = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
        if (match?.[1]) {
          return res.json({
            ok: true,
            videoId: match[1],
            title: q,
          });
        }
      }
    } catch {
      // Ignore upstream errors
    }

    return res.status(404).json({ ok: false, error: 'Không tìm thấy video YouTube phù hợp' });
  });

  app.get('/api/tts', async (req, res) => {
    const rawText = String(req.query.text || '').trim();
    const fallbackFile = path.resolve(__dirname, 'public/assets/voice-fallback.mp3');
    if (!rawText) {
      return res.sendFile(fallbackFile);
    }

    // Google translate_tts accepts up to ~200 characters per segment safely
    const safeChunk = rawText.replace(/\s+/g, ' ').slice(0, 195);
    try {
      const ttsUrl =
        `https://translate.google.com/translate_tts?ie=UTF-8&tl=vi&client=tw-ob&q=${encodeURIComponent(safeChunk)}`;
      const upstream = await fetch(ttsUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Referer: 'https://translate.google.com/',
        },
        signal: AbortSignal.timeout(3500),
      });
      if (!upstream.ok) {
        return res.sendFile(fallbackFile);
      }
      const arrayBuf = await upstream.arrayBuffer();
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.send(Buffer.from(arrayBuf));
    } catch {
      return res.sendFile(fallbackFile);
    }
  });

  // OpenStreetMap Nominatim Geocoding (with progressive Vietnamese address fallback + cache)
  const osmGeocodeCache = new Map<
    string,
    { lat: number; lon: number; displayName: string; approximate: boolean }
  >();

  function normalizeVietnameseAddress(raw: string): string {
    return raw
      .replace(/\bTP\.?\s*HCM\b/gi, 'Thành phố Hồ Chí Minh')
      .replace(/\bTPHCM\b/gi, 'Thành phố Hồ Chí Minh')
      .replace(/\bHCM\b/gi, 'Hồ Chí Minh')
      .replace(/\bQ\.?\s*(\d+|Bình Tân|Tân Phú|Tân Bình|Gò Vấp|Phú Nhuận|Bình Thạnh|Thủ Đức)\b/gi, 'Quận $1')
      .replace(/\bP\.?\s*([A-ZÀ-Ỹa-zà-ỹ0-9\s]+?)(?=,|$)/g, 'Phường $1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function buildAddressFallbackCandidates(address: string): string[] {
    const normalized = normalizeVietnameseAddress(address);
    const candidates: string[] = [];
    if (normalized) candidates.push(normalized);

    // Strip leading house/alley number (e.g., "128 Đường Tên Lửa, ..." -> "Đường Tên Lửa, ...")
    const noHouseNum = normalized.replace(/^\d+[A-Za-z0-9/-]*\s+/, '').trim();
    if (noHouseNum && noHouseNum !== normalized) {
      candidates.push(noHouseNum);
    }

    // Progressive comma-separated tail (e.g., Ward, District, City -> District, City)
    const parts = normalized.split(',').map((p) => p.trim()).filter(Boolean);
    for (let i = 1; i < parts.length; i += 1) {
      const tail = parts.slice(i).join(', ');
      if (tail && !candidates.includes(tail)) {
        candidates.push(tail);
      }
    }

    return candidates.slice(0, 5);
  }

  app.get('/api/osm/geocode', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const latParam = req.query.lat ? Number(req.query.lat) : NaN;
    const lonParam = req.query.lon ? Number(req.query.lon) : NaN;

    // Reverse geocoding if lat & lon provided
    if (Number.isFinite(latParam) && Number.isFinite(lonParam)) {
      try {
        const revUrl = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latParam}&lon=${lonParam}&accept-language=vi`;
        const resp = await fetch(revUrl, {
          headers: { 'User-Agent': 'ViLuongBusinessApp/1.0 (contact@viluong.business)' },
          signal: AbortSignal.timeout(15000),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { display_name?: string };
          return res.json({
            ok: true,
            lat: latParam,
            lon: lonParam,
            displayName: data.display_name || `${latParam.toFixed(5)}, ${lonParam.toFixed(5)}`,
            approximate: false,
          });
        }
      } catch {
        // Fall through to coordinate label
      }
      return res.json({
        ok: true,
        lat: latParam,
        lon: lonParam,
        displayName: `${latParam.toFixed(5)}, ${lonParam.toFixed(5)}`,
        approximate: false,
      });
    }

    if (!q) {
      return res.status(400).json({ ok: false, error: 'Thiếu địa chỉ tìm kiếm' });
    }

    const cacheKey = q.toLowerCase();
    const cached = osmGeocodeCache.get(cacheKey);
    if (cached) {
      return res.json({ ok: true, ...cached });
    }

    const candidates = buildAddressFallbackCandidates(q);
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      try {
        const nomUrl =
          `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=3&countrycodes=vn&accept-language=vi&q=${encodeURIComponent(candidate)}`;
        const resp = await fetch(nomUrl, {
          headers: { 'User-Agent': 'ViLuongBusinessApp/1.0 (contact@viluong.business)' },
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) continue;
        const rows = (await resp.json()) as Array<{
          lat?: string;
          lon?: string;
          display_name?: string;
        }>;
        const hit = rows?.[0];
        if (hit?.lat && hit?.lon) {
          const parsed = {
            lat: Number(hit.lat),
            lon: Number(hit.lon),
            displayName: hit.display_name || candidate,
            approximate: i > 0,
          };
          osmGeocodeCache.set(cacheKey, parsed);
          return res.json({ ok: true, ...parsed });
        }
      } catch {
        // Try next candidate
      }
    }

    // Fallback to Bình Tân, TP.HCM center if OSM search didn't match or offline
    return res.json({
      ok: true,
      lat: 10.7652,
      lon: 106.6036,
      displayName: `${q} (Ước lượng khu vực Bình Tân, TP.HCM)`,
      approximate: true,
      fallback: true,
    });
  });

  function formatOsrmStepVietnamese(step: {
    name?: string;
    distance?: number;
    maneuver?: { type?: string; modifier?: string };
  }): string {
    const road = step.name?.trim() ? ` vào ${step.name.trim()}` : '';
    const type = step.maneuver?.type || '';
    const mod = step.maneuver?.modifier || '';

    if (type === 'depart') {
      return step.name?.trim() ? `Xuất phát theo ${step.name.trim()}` : 'Xuất phát từ điểm đi';
    }
    if (type === 'arrive') {
      return 'Đến nơi giao máy';
    }
    if (type === 'roundabout' || type === 'rotary') {
      return `Đi vào vòng xuyến${road}`;
    }

    const dirMap: Record<string, string> = {
      left: 'Rẽ trái',
      'sharp left': 'Quẹo gắt trái',
      'slight left': 'Chếch sang trái',
      right: 'Rẽ phải',
      'sharp right': 'Quẹo gắt phải',
      'slight right': 'Chếch sang phải',
      straight: 'Đi thẳng',
      uturn: 'Quay đầu',
    };

    const action = dirMap[mod] || 'Tiếp tục đi';
    return `${action}${road}`;
  }

  app.get('/api/osm/route', async (req, res) => {
    const fromLat = Number(req.query.fromLat);
    const fromLon = Number(req.query.fromLon);
    const toLat = Number(req.query.toLat);
    const toLon = Number(req.query.toLon);
    const rawProfile = String(req.query.profile || 'driving');
    const osrmProfile =
      rawProfile === 'bike'
        ? 'cycling'
        : rawProfile === 'foot'
          ? 'walking'
          : 'driving';

    if (
      !Number.isFinite(fromLat) ||
      !Number.isFinite(fromLon) ||
      !Number.isFinite(toLat) ||
      !Number.isFinite(toLon)
    ) {
      return res.status(400).json({ ok: false, error: 'Tọa độ không hợp lệ' });
    }

    try {
      const osrmUrl =
        `https://router.project-osrm.org/route/v1/${osrmProfile}/${fromLon},${fromLat};${toLon},${toLat}?overview=full&geometries=geojson&steps=true`;
      const resp = await fetch(osrmUrl, {
        headers: { 'User-Agent': 'ViLuongBusinessApp/1.0' },
        signal: AbortSignal.timeout(15000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          code?: string;
          routes?: Array<{
            distance?: number;
            duration?: number;
            geometry?: { coordinates?: Array<[number, number]> };
            legs?: Array<{
              steps?: Array<{
                name?: string;
                distance?: number;
                duration?: number;
                maneuver?: { type?: string; modifier?: string };
              }>;
            }>;
          }>;
        };
        const route = data.routes?.[0];
        if (route?.geometry?.coordinates?.length) {
          const latLngs: Array<[number, number]> = route.geometry.coordinates.map(
            ([lon, lat]) => [lat, lon]
          );
          const steps = (route.legs?.[0]?.steps || []).map((s) => ({
            instruction: formatOsrmStepVietnamese(s),
            distanceMeters: Math.round(s.distance || 0),
            durationSeconds: Math.round(s.duration || 0),
          }));
          return res.json({
            ok: true,
            source: 'osrm',
            distanceMeters: Math.round(route.distance || 0),
            durationSeconds: Math.round(route.duration || 0),
            coordinates: latLngs,
            steps,
          });
        }
      }
    } catch {
      // Fall back to direct Haversine line below
    }

    // Haversine straight-line fallback if OSRM server is unavailable
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const R = 6371000;
    const dLat = toRad(toLat - fromLat);
    const dLon = toRad(toLon - fromLon);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(fromLat)) * Math.cos(toRad(toLat)) * Math.sin(dLon / 2) ** 2;
    const dist = Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
    const speedMps = osrmProfile === 'walking' ? 1.3 : osrmProfile === 'cycling' ? 4.2 : 8.5;
    const dur = Math.max(60, Math.round(dist / speedMps));

    return res.json({
      ok: true,
      source: 'fallback',
      distanceMeters: dist,
      durationSeconds: dur,
      coordinates: [
        [fromLat, fromLon],
        [toLat, toLon],
      ],
      steps: [
        {
          instruction: 'Đi theo hướng tuyến đường thẳng ước tính tới điểm giao máy',
          distanceMeters: dist,
          durationSeconds: dur,
        },
      ],
    });
  });

  // Stateless multi-provider adapter relay (avoids 3P CORS in web browser; never persists client keys)
  app.post('/api/ai/unified', async (req, res) => {
    const body = req.body as {
      provider?: string;
      apiKey?: string;
      model?: string;
      baseUrl?: string;
      systemPrompt?: string;
      userPrompt?: string;
      history?: Array<{ role: 'user' | 'assistant'; text: string }>;
      imageBase64?: string;
      mimeType?: string;
      expectJson?: boolean;
      temperature?: number;
      timeoutMs?: number;
    };

    const provider = String(body.provider || 'gemini').trim();
    const apiKey = String(body.apiKey || '').trim();
    const model = String(body.model || '').trim();
    if (!apiKey || apiKey.length < 6) {
      return res.status(401).json({ ok: false, statusCode: 401, error: 'Thiếu API Key hợp lệ.' });
    }

    const timeoutMs = Math.min(25000, Math.max(15000, Number(body.timeoutMs || 15000)));
    try {
      if (provider === 'gemini') {
        const targetModel = model || 'gemini-2.5-flash';
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          targetModel
        )}:generateContent?key=${encodeURIComponent(apiKey)}`;

        const parts: Array<Record<string, unknown>> = [];
        if (body.imageBase64) {
          parts.push({
            inlineData: {
              mimeType: body.mimeType || 'image/jpeg',
              data: body.imageBase64.replace(/^data:[^;]+;base64,/, ''),
            },
          });
        }
        const historyBlock = body.history?.length
          ? body.history
              .slice(-6)
              .map((h) => `${h.role === 'user' ? 'Người dùng' : 'Trợ lý'}: ${h.text}`)
              .join('\n')
          : '';
        parts.push({
          text: historyBlock ? `${historyBlock}\n\n${body.userPrompt || ''}` : body.userPrompt || '',
        });

        const payload: Record<string, unknown> = {
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: body.temperature ?? 0.4,
            ...(body.expectJson ? { responseMimeType: 'application/json' } : {}),
          },
        };
        if (body.systemPrompt) {
          payload.systemInstruction = { parts: [{ text: body.systemPrompt }] };
        }

        const upstream = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json = (await upstream.json().catch(() => ({}))) as {
          error?: { message?: string };
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        if (!upstream.ok) {
          return res.status(upstream.status).json({
            ok: false,
            statusCode: upstream.status,
            error: json.error?.message || `HTTP ${upstream.status}`,
          });
        }
        const out = json.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
        if (!out.trim()) {
          return res.status(502).json({ ok: false, statusCode: 502, error: 'Phản hồi trống từ Gemini.' });
        }
        return res.json({ ok: true, text: out.trim() });
      }

      if (provider === 'anthropic') {
        const contentParts: Array<Record<string, unknown>> = [];
        if (body.imageBase64) {
          contentParts.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: body.mimeType || 'image/jpeg',
              data: body.imageBase64.replace(/^data:[^;]+;base64,/, ''),
            },
          });
        }
        contentParts.push({ type: 'text', text: body.userPrompt || '' });

        const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = (
          body.history || []
        )
          .slice(-6)
          .map((h) => ({ role: h.role, content: h.text }));
        messages.push({ role: 'user', content: contentParts });

        const upstream = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: model || 'claude-3-5-haiku-latest',
            max_tokens: 1600,
            system: body.systemPrompt || '',
            messages,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json = (await upstream.json().catch(() => ({}))) as {
          error?: { message?: string };
          content?: Array<{ text?: string }>;
        };
        if (!upstream.ok) {
          return res.status(upstream.status).json({
            ok: false,
            statusCode: upstream.status,
            error: json.error?.message || `HTTP ${upstream.status}`,
          });
        }
        const out = json.content?.map((c) => c.text || '').join('') || '';
        if (!out.trim()) {
          return res.status(502).json({ ok: false, statusCode: 502, error: 'Phản hồi trống từ Claude.' });
        }
        return res.json({ ok: true, text: out.trim() });
      }

      const endpointMap: Record<string, string> = {
        openai: 'https://api.openai.com/v1/chat/completions',
        openrouter: 'https://openrouter.ai/api/v1/chat/completions',
        groq: 'https://api.groq.com/openai/v1/chat/completions',
        deepseek: 'https://api.deepseek.com/chat/completions',
      };
      let endpoint = endpointMap[provider] || String(body.baseUrl || '').trim();
      if (provider === 'custom' && endpoint && !endpoint.endsWith('/chat/completions')) {
        endpoint = `${endpoint.replace(/\/+$/, '')}/chat/completions`;
      }
      if (!endpoint.startsWith('https://') && !endpoint.startsWith('http://localhost')) {
        return res.status(400).json({ ok: false, statusCode: 400, error: 'Endpoint Custom không hợp lệ (cần https://).' });
      }

      const userContent: unknown = body.imageBase64
        ? [
            { type: 'text', text: body.userPrompt || '' },
            {
              type: 'image_url',
              image_url: {
                url: body.imageBase64.startsWith('data:')
                  ? body.imageBase64
                  : `data:${body.mimeType || 'image/jpeg'};base64,${body.imageBase64}`,
              },
            },
          ]
        : body.userPrompt || '';

      const messages: Array<{ role: string; content: unknown }> = [];
      if (body.systemPrompt) messages.push({ role: 'system', content: body.systemPrompt });
      for (const h of (body.history || []).slice(-6)) {
        messages.push({ role: h.role, content: h.text });
      }
      messages.push({ role: 'user', content: userContent });

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      };
      if (provider === 'openrouter') {
        headers['HTTP-Referer'] = 'https://viluong.business';
        headers['X-Title'] = 'Vi Luong Business';
      }

      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: model || 'gpt-4o-mini',
          messages,
          temperature: body.temperature ?? 0.4,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = (await upstream.json().catch(() => ({}))) as {
        error?: { message?: string };
        message?: string;
        choices?: Array<{ message?: { content?: string } }>;
      };
      if (!upstream.ok) {
        return res.status(upstream.status).json({
          ok: false,
          statusCode: upstream.status,
          error: json.error?.message || json.message || `HTTP ${upstream.status}`,
        });
      }
      const out = json.choices?.[0]?.message?.content || '';
      if (!out.trim()) {
        return res.status(502).json({ ok: false, statusCode: 502, error: 'Phản hồi trống từ máy chủ AI.' });
      }
      return res.json({ ok: true, text: out.trim() });
    } catch (err: unknown) {
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      return res.status(isTimeout ? 408 : 502).json({
        ok: false,
        statusCode: isTimeout ? 408 : 502,
        error: isTimeout ? 'Quá thời gian phản hồi (Timeout).' : 'Không thể kết nối máy chủ nguồn AI.',
      });
    }
  });

  const crc32Table = (() => {
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      tbl[n] = c >>> 0;
    }
    return tbl;
  })();

  const computeCrc32 = (buf: Buffer): number => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      crc = crc32Table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };

  const buildProjectZipBuffer = (rootDir: string, onlyRelPaths?: Set<string>): Buffer => {
    const excludeDirs = new Set([
      'node_modules',
      'dist',
      'build',
      '.git',
      '.aistudio',
      '.gradle',
    ]);
    const excludeRelPrefixes = [
      'android/app/build/',
      'android/build/',
      'android/.gradle/',
      'public/assets/aistudio/',
    ];
    const excludeFiles = new Set(['.env', '.DS_Store']);

    const entries: Array<{ relPath: string; data: Buffer; mtime: Date; executable: boolean }> = [];

    const walk = (dir: string, relBase: string) => {
      const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const item of items) {
        const relPath = relBase ? `${relBase}/${item.name}` : item.name;
        const fullPath = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (excludeDirs.has(item.name)) continue;
          if (excludeRelPrefixes.some((p) => `${relPath}/`.startsWith(p))) continue;
          walk(fullPath, relPath);
        } else if (item.isFile()) {
          if (excludeFiles.has(item.name) || item.name.endsWith('.log')) continue;
          if (excludeRelPrefixes.some((p) => relPath.startsWith(p))) continue;
          if (onlyRelPaths && !onlyRelPaths.has(relPath)) continue;
          const st = fs.statSync(fullPath);
          const data = fs.readFileSync(fullPath);
          entries.push({
            relPath,
            data,
            mtime: st.mtime,
            executable: relPath === 'android/gradlew' || (st.mode & 0o111) !== 0,
          });
        }
      }
    };

    walk(rootDir, '');

    const localChunks: Buffer[] = [];
    const centralChunks: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.relPath, 'utf8');
      const crc = computeCrc32(entry.data);
      const compressed = zlib.deflateRawSync(entry.data, { level: 6 });

      const d = entry.mtime;
      const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
      const dosDate = (((Math.max(1980, d.getFullYear()) - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4); // version needed
      localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
      localHeader.writeUInt16LE(8, 8); // DEFLATE
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(compressed.length, 18);
      localHeader.writeUInt32LE(entry.data.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);

      localChunks.push(localHeader, nameBuf, compressed);

      const centralHeader = Buffer.alloc(46);
      centralHeader.writeUInt32LE(0x02014b50, 0);
      centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix + PKZIP 2.0
      centralHeader.writeUInt16LE(20, 6);
      centralHeader.writeUInt16LE(0x0800, 8);
      centralHeader.writeUInt16LE(8, 10);
      centralHeader.writeUInt16LE(dosTime, 12);
      centralHeader.writeUInt16LE(dosDate, 14);
      centralHeader.writeUInt32LE(crc, 16);
      centralHeader.writeUInt32LE(compressed.length, 20);
      centralHeader.writeUInt32LE(entry.data.length, 24);
      centralHeader.writeUInt16LE(nameBuf.length, 28);
      centralHeader.writeUInt16LE(0, 30);
      centralHeader.writeUInt16LE(0, 32);
      centralHeader.writeUInt16LE(0, 34);
      centralHeader.writeUInt16LE(0, 36);
      const posixMode = entry.executable ? 0o100755 : 0o100644;
      centralHeader.writeUInt32LE((posixMode << 16) >>> 0, 38);
      centralHeader.writeUInt32LE(offset >>> 0, 42);

      centralChunks.push(centralHeader, nameBuf);
      offset += localHeader.length + nameBuf.length + compressed.length;
    }

    const centralSize = centralChunks.reduce((sum, b) => sum + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize >>> 0, 12);
    eocd.writeUInt32LE(offset >>> 0, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, ...centralChunks, eocd]);
  };

  const CAPACITOR_STARTER_FILES = [
    'capacitor.config.ts',
    'package.json',
    'www/index.html',
    'www/style.css',
    'www/app.js',
  ] as const;

  app.get('/api/project-structure', (_req, res) => {
    try {
      const files: Record<string, string> = {};
      for (const rel of CAPACITOR_STARTER_FILES) {
        const full = path.join(__dirname, rel);
        if (fs.existsSync(full)) {
          files[rel] = fs.readFileSync(full, 'utf8');
        }
      }

      let plugins: Array<{ name: string; version: string }> = [];
      try {
        const pkg = JSON.parse(files['package.json'] || '{}') as {
          dependencies?: Record<string, string>;
        };
        const deps = pkg.dependencies || {};
        plugins = Object.entries(deps)
          .filter(
            ([k]) =>
              k.startsWith('@capacitor/') ||
              k === '@google/genai' ||
              k === 'firebase' ||
              k === 'leaflet' ||
              k === 'html2canvas'
          )
          .map(([name, version]) => ({ name, version }));
      } catch {
        plugins = [];
      }

      return res.json({
        ok: true,
        appId: 'com.viluong.ai.business',
        appName: 'VĨ LƯƠNG Ai BUSINESS',
        files,
        plugins,
        tree: [
          'capacitor.config.ts',
          'package.json',
          'www/',
          '  ├── index.html   (Khung ứng dụng 7 tab + AI bubble + Modal in phiếu)',
          '  ├── style.css    (Liquid Glass 3D + 5 giao diện + responsive mobile/desktop)',
          '  └── app.js       (Logic 7 tab: Tổng quan, Đơn hàng, Kho, Khách, Trợ lý AI, Đọc TB, Cài đặt)',
          'src/               (Bản React + TypeScript đầy đủ)',
          'android/           (Dự án Android Studio + Gradle + ViLuongBridgePlugin)',
        ],
      });
    } catch (err: unknown) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không đọc được cấu trúc dự án.',
      });
    }
  });

  app.get('/api/export/capacitor-starter.zip', (_req, res) => {
    try {
      const zipBuffer = buildProjectZipBuffer(__dirname, new Set(CAPACITOR_STARTER_FILES));
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="vi-luong-capacitor-7tabs-starter.zip"'
      );
      res.setHeader('Content-Length', String(zipBuffer.length));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(zipBuffer);
    } catch (err: unknown) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không thể đóng gói file ZIP cấu trúc.',
      });
    }
  });

  app.get('/api/export/source.zip', (_req, res) => {
    try {
      const zipBuffer = buildProjectZipBuffer(__dirname);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="vi-luong-ai-business-android-source.zip"'
      );
      res.setHeader('Content-Length', String(zipBuffer.length));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(zipBuffer);
    } catch (err: unknown) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Không thể đóng gói file ZIP.',
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VĨ LƯƠNG BUSINESS server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
