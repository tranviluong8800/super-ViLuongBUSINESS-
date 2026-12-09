import { Network } from '@capacitor/network';
import { Preferences } from '@capacitor/preferences';
import {
  AiProviderType,
  ApiKeyManagerConfig,
  ApiKeySlot,
  ApiRoutingMode,
  Customer,
} from '../types/app';
import { getBridge, isNativeAndroid } from '../utils/capacitorBridge';

export const MAX_API_KEY_SLOTS = 7;
export const MAX_KEY_FAILOVER_RETRIES = 3;
export const ONLINE_AI_TIMEOUT_MS = 15000;
const STORAGE_KEY = 'vl_api_key_manager_v1';

export async function isNetworkConnected(): Promise<boolean> {
  try {
    const status = await Network.getStatus();
    return Boolean(status.connected);
  } catch {
    return typeof navigator === 'undefined' ? true : navigator.onLine;
  }
}

export interface ProviderPreset {
  id: AiProviderType;
  name: string;
  defaultModel: string;
  defaultBaseUrl: string;
  portalUrl: string;
  supportsVision: boolean;
  needsBaseUrl: boolean;
}

export const AI_PROVIDER_PRESETS: Record<AiProviderType, ProviderPreset> = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    portalUrl: 'https://aistudio.google.com/apikey',
    supportsVision: true,
    needsBaseUrl: false,
  },
  openai: {
    id: 'openai',
    name: 'OpenAI (ChatGPT)',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.openai.com/v1/chat/completions',
    portalUrl: 'https://platform.openai.com/api-keys',
    supportsVision: true,
    needsBaseUrl: false,
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
    defaultBaseUrl: 'https://openrouter.ai/api/v1/chat/completions',
    portalUrl: 'https://openrouter.ai/keys',
    supportsVision: true,
    needsBaseUrl: false,
  },
  groq: {
    id: 'groq',
    name: 'Groq Cloud',
    defaultModel: 'llama-3.3-70b-versatile',
    defaultBaseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    portalUrl: 'https://console.groq.com/keys',
    supportsVision: false,
    needsBaseUrl: false,
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    defaultModel: 'deepseek-chat',
    defaultBaseUrl: 'https://api.deepseek.com/chat/completions',
    portalUrl: 'https://platform.deepseek.com/api_keys',
    supportsVision: false,
    needsBaseUrl: false,
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    defaultModel: 'claude-3-5-haiku-latest',
    defaultBaseUrl: 'https://api.anthropic.com/v1/messages',
    portalUrl: 'https://console.anthropic.com/settings/keys',
    supportsVision: true,
    needsBaseUrl: false,
  },
  custom: {
    id: 'custom',
    name: 'Custom OpenAI-Compatible',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.together.xyz/v1/chat/completions',
    portalUrl: 'https://openrouter.ai/keys',
    supportsVision: false,
    needsBaseUrl: true,
  },
};

export const AI_PROVIDER_LIST: ProviderPreset[] = [
  AI_PROVIDER_PRESETS.gemini,
  AI_PROVIDER_PRESETS.openai,
  AI_PROVIDER_PRESETS.openrouter,
  AI_PROVIDER_PRESETS.groq,
  AI_PROVIDER_PRESETS.deepseek,
  AI_PROVIDER_PRESETS.anthropic,
  AI_PROVIDER_PRESETS.custom,
];

export class AllApiKeysExhaustedError extends Error {
  readonly attemptedCount: number;
  readonly details: string;

  constructor(attemptedCount: number, details?: string) {
    super(
      details ||
        'Tất cả API Key đã hết hạn mức hoặc gặp lỗi. Anh vui lòng kiểm tra lại key trong Cài đặt.'
    );
    this.name = 'AllApiKeysExhaustedError';
    this.attemptedCount = attemptedCount;
    this.details = this.message;
  }
}

export interface UnifiedAiRequest {
  systemPrompt: string;
  userPrompt: string;
  history?: Array<{ role: 'user' | 'assistant'; text: string }>;
  imageBase64?: string;
  mimeType?: string;
  expectJson?: boolean;
  temperature?: number;
  timeoutMs?: number;
}

export interface UnifiedAiResponse {
  ok: boolean;
  text: string;
  provider: AiProviderType;
  slotId: string;
  slotIndex: number;
  model: string;
  attempts: number;
  failoverOccurred: boolean;
}

class ProviderCallError extends Error {
  statusCode: number;
  kind: 'quota' | 'auth' | 'transient' | 'invalid_request';

  constructor(
    message: string,
    statusCode: number,
    kind: 'quota' | 'auth' | 'transient' | 'invalid_request'
  ) {
    super(message);
    this.statusCode = statusCode;
    this.kind = kind;
  }
}

const listeners = new Set<(cfg: ApiKeyManagerConfig) => void>();
let hydratedFromNative = false;

function defaultConfig(): ApiKeyManagerConfig {
  return {
    routingMode: 'priority',
    cooldownMinutes: 20,
    roundRobinCursor: 0,
    slots: [],
  };
}

function normalizeSlot(raw: Partial<ApiKeySlot>, idx: number): ApiKeySlot {
  const provider: AiProviderType =
    raw.provider && AI_PROVIDER_PRESETS[raw.provider] ? raw.provider : 'gemini';
  const preset = AI_PROVIDER_PRESETS[provider];
  const enabled = raw.enabled !== false;
  return {
    id: raw.id || `slot-${idx + 1}`,
    slotIndex: idx + 1,
    provider,
    label: (raw.label || preset.name).trim() || preset.name,
    apiKey: String(raw.apiKey || '').trim(),
    model: String(raw.model || preset.defaultModel).trim() || preset.defaultModel,
    baseUrl: raw.baseUrl ? String(raw.baseUrl).trim() : preset.needsBaseUrl ? preset.defaultBaseUrl : undefined,
    priority: Math.min(MAX_API_KEY_SLOTS, Math.max(1, Number(raw.priority || idx + 1))),
    enabled,
    status: !enabled
      ? 'disabled'
      : raw.status === 'cooldown' || raw.status === 'error'
        ? raw.status
        : 'active',
    cooldownUntil: typeof raw.cooldownUntil === 'number' ? raw.cooldownUntil : undefined,
    lastError: raw.lastError,
    lastErrorCode: raw.lastErrorCode,
    lastErrorAt: raw.lastErrorAt,
    lastUsedAt: raw.lastUsedAt,
    successCount: Number(raw.successCount || 0),
    failCount: Number(raw.failCount || 0),
  };
}

function refreshStatusesInPlace(cfg: ApiKeyManagerConfig): ApiKeyManagerConfig {
  const now = Date.now();
  const todayStr = new Date(now).toDateString();
  const nextSlots = cfg.slots.slice(0, MAX_API_KEY_SLOTS).map((s, idx) => {
    const slot = normalizeSlot(s, idx);
    if (!slot.enabled) {
      return { ...slot, status: 'disabled' as const };
    }
    if (slot.status === 'cooldown') {
      const expired = !slot.cooldownUntil || now >= slot.cooldownUntil;
      const newDay =
        typeof slot.lastErrorAt === 'number' &&
        new Date(slot.lastErrorAt).toDateString() !== todayStr;
      if (expired || newDay) {
        return {
          ...slot,
          status: 'active' as const,
          cooldownUntil: undefined,
          lastError: undefined,
          lastErrorCode: undefined,
        };
      }
    }
    return slot;
  });

  return {
    routingMode: cfg.routingMode === 'round_robin' ? 'round_robin' : 'priority',
    cooldownMinutes: Math.min(60, Math.max(15, Number(cfg.cooldownMinutes || 20))),
    roundRobinCursor: Math.max(0, Number(cfg.roundRobinCursor || 0)),
    slots: nextSlots,
  };
}

export function loadApiKeyManagerConfig(): ApiKeyManagerConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultConfig();
    const parsed = JSON.parse(raw) as Partial<ApiKeyManagerConfig>;
    return refreshStatusesInPlace({
      routingMode: parsed.routingMode === 'round_robin' ? 'round_robin' : 'priority',
      cooldownMinutes: Number(parsed.cooldownMinutes || 20),
      roundRobinCursor: Number(parsed.roundRobinCursor || 0),
      slots: Array.isArray(parsed.slots)
        ? parsed.slots.slice(0, MAX_API_KEY_SLOTS).map((s, i) => normalizeSlot(s, i))
        : [],
    });
  } catch {
    return defaultConfig();
  }
}

export function saveApiKeyManagerConfig(cfg: ApiKeyManagerConfig): ApiKeyManagerConfig {
  const clean = refreshStatusesInPlace(cfg);
  const serialized = JSON.stringify(clean);
  try {
    localStorage.setItem(STORAGE_KEY, serialized);
  } catch {
    // Ignore browser quota issues
  }
  void Preferences.set({ key: STORAGE_KEY, value: serialized }).catch(() => {});
  const bridge = getBridge();
  if (bridge?.saveSecureApiKeys) {
    void bridge.saveSecureApiKeys({ payload: serialized }).catch(() => {});
  }
  listeners.forEach((cb) => {
    try {
      cb(clean);
    } catch {
      // Ignore subscriber errors
    }
  });
  return clean;
}

export async function initApiKeyManagerVault(): Promise<ApiKeyManagerConfig> {
  const localCfg = loadApiKeyManagerConfig();
  if (hydratedFromNative) return localCfg;
  hydratedFromNative = true;

  const bridge = getBridge();
  if (bridge?.loadSecureApiKeys) {
    try {
      const res = await bridge.loadSecureApiKeys();
      if (res?.payload && res.payload.trim().startsWith('{')) {
        const parsed = JSON.parse(res.payload) as Partial<ApiKeyManagerConfig>;
        const merged = refreshStatusesInPlace({
          routingMode: parsed.routingMode === 'round_robin' ? 'round_robin' : 'priority',
          cooldownMinutes: Number(parsed.cooldownMinutes || 20),
          roundRobinCursor: Number(parsed.roundRobinCursor || 0),
          slots: Array.isArray(parsed.slots)
            ? parsed.slots.slice(0, MAX_API_KEY_SLOTS).map((s, i) => normalizeSlot(s, i))
            : [],
        });
        const serialized = JSON.stringify(merged);
        localStorage.setItem(STORAGE_KEY, serialized);
        void Preferences.set({ key: STORAGE_KEY, value: serialized }).catch(() => {});
        listeners.forEach((cb) => cb(merged));
        return merged;
      }
    } catch {
      // Fall back to Preferences / localStorage below
    }
  }

  try {
    const prefRes = await Preferences.get({ key: STORAGE_KEY });
    if (prefRes?.value && prefRes.value.trim().startsWith('{')) {
      const parsed = JSON.parse(prefRes.value) as Partial<ApiKeyManagerConfig>;
      const merged = refreshStatusesInPlace({
        routingMode: parsed.routingMode === 'round_robin' ? 'round_robin' : 'priority',
        cooldownMinutes: Number(parsed.cooldownMinutes || 20),
        roundRobinCursor: Number(parsed.roundRobinCursor || 0),
        slots: Array.isArray(parsed.slots)
          ? parsed.slots.slice(0, MAX_API_KEY_SLOTS).map((s, i) => normalizeSlot(s, i))
          : [],
      });
      localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
      listeners.forEach((cb) => cb(merged));
      return merged;
    }
    if (localCfg.slots.length > 0) {
      const serialized = JSON.stringify(localCfg);
      void Preferences.set({ key: STORAGE_KEY, value: serialized }).catch(() => {});
      if (bridge?.saveSecureApiKeys) {
        await bridge.saveSecureApiKeys({ payload: serialized });
      }
    }
  } catch {
    // Fall back safely to local cache
  }
  return localCfg;
}

export function subscribeApiKeyManager(cb: (cfg: ApiKeyManagerConfig) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function createEmptyApiKeySlot(
  provider: AiProviderType = 'gemini',
  existingSlots: ApiKeySlot[] = []
): ApiKeySlot {
  const preset = AI_PROVIDER_PRESETS[provider];
  const nextIndex = existingSlots.length + 1;
  return {
    id: `slot-${Date.now()}-${nextIndex}`,
    slotIndex: nextIndex,
    provider,
    label: preset.name,
    apiKey: '',
    model: preset.defaultModel,
    baseUrl: preset.needsBaseUrl ? preset.defaultBaseUrl : undefined,
    priority: Math.min(MAX_API_KEY_SLOTS, nextIndex),
    enabled: true,
    status: 'active',
    successCount: 0,
    failCount: 0,
  };
}

export function upsertApiKeySlot(slot: ApiKeySlot): ApiKeyManagerConfig {
  const cfg = loadApiKeyManagerConfig();
  const idx = cfg.slots.findIndex((s) => s.id === slot.id);
  const nextSlots = [...cfg.slots];

  const normalized = normalizeSlot(slot, idx >= 0 ? idx : nextSlots.length);
  if (idx >= 0) {
    const prev = nextSlots[idx];
    const keyChanged =
      prev.apiKey !== normalized.apiKey ||
      prev.provider !== normalized.provider ||
      prev.baseUrl !== normalized.baseUrl ||
      prev.model !== normalized.model;
    nextSlots[idx] = keyChanged
      ? {
          ...normalized,
          status: normalized.enabled ? 'active' : 'disabled',
          cooldownUntil: undefined,
          lastError: undefined,
          lastErrorCode: undefined,
        }
      : normalized;
  } else if (nextSlots.length < MAX_API_KEY_SLOTS) {
    nextSlots.push(normalized);
  }

  return saveApiKeyManagerConfig({ ...cfg, slots: nextSlots });
}

export function deleteApiKeySlot(slotId: string): ApiKeyManagerConfig {
  const cfg = loadApiKeyManagerConfig();
  const remaining = cfg.slots
    .filter((s) => s.id !== slotId)
    .map((s, idx) => ({ ...s, slotIndex: idx + 1 }));
  return saveApiKeyManagerConfig({ ...cfg, slots: remaining });
}

export function setRoutingConfig(patch: {
  routingMode?: ApiRoutingMode;
  cooldownMinutes?: number;
}): ApiKeyManagerConfig {
  const cfg = loadApiKeyManagerConfig();
  return saveApiKeyManagerConfig({
    ...cfg,
    ...patch,
  });
}

export function resetAllApiKeyStatuses(): ApiKeyManagerConfig {
  const cfg = loadApiKeyManagerConfig();
  const nextSlots = cfg.slots.map((s) => ({
    ...s,
    status: s.enabled ? ('active' as const) : ('disabled' as const),
    cooldownUntil: undefined,
    lastError: undefined,
    lastErrorCode: undefined,
  }));
  return saveApiKeyManagerConfig({ ...cfg, slots: nextSlots });
}

export function hasConfiguredClientSlots(): boolean {
  const cfg = loadApiKeyManagerConfig();
  return cfg.slots.some((s) => s.enabled && s.apiKey.trim().length > 5);
}

export function getApiKeySummaryStats() {
  const cfg = loadApiKeyManagerConfig();
  const configured = cfg.slots.filter((s) => s.apiKey.trim().length > 5);
  const enabled = configured.filter((s) => s.enabled);
  const active = enabled.filter((s) => s.status === 'active');
  const cooldown = enabled.filter((s) => s.status === 'cooldown');
  const errored = enabled.filter((s) => s.status === 'error');
  const firstActive = [...active].sort((a, b) => a.priority - b.priority)[0];

  return {
    totalSlots: cfg.slots.length,
    configuredCount: configured.length,
    enabledCount: enabled.length,
    activeCount: active.length,
    cooldownCount: cooldown.length,
    errorCount: errored.length,
    allExhausted: enabled.length > 0 && active.length === 0,
    activeSlotIndex: firstActive?.slotIndex ?? 0,
    activeProviderName: firstActive ? AI_PROVIDER_PRESETS[firstActive.provider].name : '',
  };
}

function classifyError(statusCode: number, message: string): ProviderCallError {
  const lower = (message || '').toLowerCase();
  if (
    statusCode === 429 ||
    statusCode === 402 ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('resource_exhausted') ||
    lower.includes('insufficient') ||
    lower.includes('credit') ||
    lower.includes('balance') ||
    lower.includes('too many requests')
  ) {
    return new ProviderCallError(
      message || `Hết hạn mức / Tín dụng (HTTP ${statusCode || 429})`,
      statusCode || 429,
      'quota'
    );
  }
  if (
    statusCode === 401 ||
    statusCode === 403 ||
    lower.includes('invalid api key') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key expired') ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    lower.includes('permission_denied') ||
    lower.includes('authentication')
  ) {
    return new ProviderCallError(
      message || `API Key không hợp lệ hoặc hết hạn (HTTP ${statusCode || 401})`,
      statusCode || 401,
      'auth'
    );
  }
  if (statusCode === 400 || statusCode === 404) {
    return new ProviderCallError(
      message || `Sai cấu hình model hoặc endpoint (HTTP ${statusCode})`,
      statusCode,
      'invalid_request'
    );
  }
  return new ProviderCallError(
    message || `Lỗi kết nối máy chủ AI (HTTP ${statusCode || 0})`,
    statusCode || 0,
    'transient'
  );
}

function resolveOpenAiEndpoint(slot: ApiKeySlot): string {
  const preset = AI_PROVIDER_PRESETS[slot.provider];
  const raw = (slot.baseUrl || preset.defaultBaseUrl).trim();
  if (!raw) return preset.defaultBaseUrl;
  if (slot.provider === 'custom' && !raw.endsWith('/chat/completions')) {
    return `${raw.replace(/\/+$/, '')}/chat/completions`;
  }
  return raw;
}

async function callProviderDirectHttps(
  slot: ApiKeySlot,
  req: UnifiedAiRequest
): Promise<string> {
  const timeoutMs = req.timeoutMs ?? ONLINE_AI_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const apiKey = slot.apiKey.trim();
    const model = (slot.model || AI_PROVIDER_PRESETS[slot.provider].defaultModel).trim();

    if (slot.provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const parts: Array<Record<string, unknown>> = [];
      if (req.imageBase64) {
        parts.push({
          inlineData: {
            mimeType: req.mimeType || 'image/jpeg',
            data: req.imageBase64.replace(/^data:[^;]+;base64,/, ''),
          },
        });
      }
      const historyBlock = req.history?.length
        ? req.history
            .slice(-6)
            .map((h) => `${h.role === 'user' ? 'Người dùng' : 'Trợ lý'}: ${h.text}`)
            .join('\n')
        : '';
      parts.push({
        text: historyBlock ? `${historyBlock}\n\n${req.userPrompt}` : req.userPrompt,
      });

      const body: Record<string, unknown> = {
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: req.temperature ?? 0.4,
          ...(req.expectJson ? { responseMimeType: 'application/json' } : {}),
        },
      };
      if (req.systemPrompt) {
        body.systemInstruction = { parts: [{ text: req.systemPrompt }] };
      }

      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const json = (await resp.json().catch(() => ({}))) as {
        error?: { message?: string };
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      if (!resp.ok) {
        throw classifyError(resp.status, json.error?.message || `HTTP ${resp.status}`);
      }
      const out = json.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      if (!out.trim()) throw new ProviderCallError('Phản hồi trống từ Gemini', 502, 'transient');
      return out.trim();
    }

    if (slot.provider === 'anthropic') {
      const contentParts: Array<Record<string, unknown>> = [];
      if (req.imageBase64) {
        contentParts.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: req.mimeType || 'image/jpeg',
            data: req.imageBase64.replace(/^data:[^;]+;base64,/, ''),
          },
        });
      }
      contentParts.push({ type: 'text', text: req.userPrompt });

      const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = (
        req.history || []
      )
        .slice(-6)
        .map((h) => ({ role: h.role, content: h.text }));
      messages.push({ role: 'user', content: contentParts });

      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1600,
          system: req.systemPrompt,
          messages,
        }),
        signal: controller.signal,
      });

      const json = (await resp.json().catch(() => ({}))) as {
        error?: { message?: string };
        content?: Array<{ type?: string; text?: string }>;
      };
      if (!resp.ok) {
        throw classifyError(resp.status, json.error?.message || `HTTP ${resp.status}`);
      }
      const out = json.content?.map((c) => c.text || '').join('') || '';
      if (!out.trim()) throw new ProviderCallError('Phản hồi trống từ Claude', 502, 'transient');
      return out.trim();
    }

    // OpenAI / OpenRouter / Groq / DeepSeek / Custom OpenAI-compatible
    const endpoint = resolveOpenAiEndpoint(slot);
    if (!endpoint.startsWith('https://') && !endpoint.startsWith('http://localhost')) {
      throw new ProviderCallError('Endpoint phải bắt đầu bằng https://', 400, 'invalid_request');
    }

    const userContent: unknown = req.imageBase64
      ? [
          { type: 'text', text: req.userPrompt },
          {
            type: 'image_url',
            image_url: {
              url: req.imageBase64.startsWith('data:')
                ? req.imageBase64
                : `data:${req.mimeType || 'image/jpeg'};base64,${req.imageBase64}`,
            },
          },
        ]
      : req.userPrompt;

    const messages: Array<{ role: string; content: unknown }> = [];
    if (req.systemPrompt) {
      messages.push({ role: 'system', content: req.systemPrompt });
    }
    for (const h of (req.history || []).slice(-6)) {
      messages.push({ role: h.role, content: h.text });
    }
    messages.push({ role: 'user', content: userContent });

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    if (slot.provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://viluong.business';
      headers['X-Title'] = 'Vi Luong Business';
    }

    const payload: Record<string, unknown> = {
      model,
      messages,
      temperature: req.temperature ?? 0.4,
    };
    if (req.expectJson && (slot.provider === 'openai' || slot.provider === 'groq' || slot.provider === 'deepseek')) {
      payload.response_format = { type: 'json_object' };
    }

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const json = (await resp.json().catch(() => ({}))) as {
      error?: { message?: string };
      message?: string;
      choices?: Array<{ message?: { content?: string } }>;
    };
    if (!resp.ok) {
      throw classifyError(
        resp.status,
        json.error?.message || json.message || `HTTP ${resp.status}`
      );
    }
    const out = json.choices?.[0]?.message?.content || '';
    if (!out.trim()) {
      throw new ProviderCallError('Phản hồi trống từ nhà cung cấp AI', 502, 'transient');
    }
    return out.trim();
  } catch (err: unknown) {
    if (err instanceof ProviderCallError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ProviderCallError('Quá thời gian phản hồi (Timeout)', 408, 'transient');
    }
    throw new ProviderCallError(
      err instanceof Error ? err.message : 'Lỗi kết nối mạng',
      0,
      'transient'
    );
  } finally {
    window.clearTimeout(timer);
  }
}

async function callProviderViaProxyOrDirect(
  slot: ApiKeySlot,
  req: UnifiedAiRequest
): Promise<string> {
  // On native Android APK, call provider HTTPS directly (no local Express server)
  if (isNativeAndroid()) {
    return callProviderDirectHttps(slot, req);
  }

  // On Web Preview, use stateless /api/ai/unified proxy first to prevent 3P browser CORS
  const timeoutMs = req.timeoutMs ?? ONLINE_AI_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch('/api/ai/unified', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: slot.provider,
        apiKey: slot.apiKey.trim(),
        model: slot.model,
        baseUrl: slot.baseUrl,
        ...req,
        timeoutMs,
      }),
      signal: controller.signal,
    });
    if (resp.status === 404) {
      return callProviderDirectHttps(slot, req);
    }
    const data = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      text?: string;
      statusCode?: number;
      error?: string;
    };
    if (!resp.ok || !data.ok || !data.text) {
      throw classifyError(data.statusCode ?? resp.status, data.error || `HTTP ${resp.status}`);
    }
    return data.text;
  } catch (err: unknown) {
    if (err instanceof ProviderCallError) throw err;
    return callProviderDirectHttps(slot, req);
  } finally {
    window.clearTimeout(timer);
  }
}

function recordSlotOutcome(
  slotId: string,
  outcome: { ok: true } | { ok: false; err: ProviderCallError },
  cooldownMinutes: number
): void {
  const cfg = loadApiKeyManagerConfig();
  const now = Date.now();
  const nextSlots = cfg.slots.map((s) => {
    if (s.id !== slotId) return s;
    if (outcome.ok) {
      return {
        ...s,
        status: s.enabled ? ('active' as const) : ('disabled' as const),
        cooldownUntil: undefined,
        lastError: undefined,
        lastErrorCode: undefined,
        lastUsedAt: now,
        successCount: (s.successCount || 0) + 1,
      };
    }

    const { err } = outcome;
    if (err.kind === 'auth') {
      return {
        ...s,
        status: 'error' as const,
        lastError: err.message,
        lastErrorCode: err.statusCode,
        lastErrorAt: now,
        failCount: (s.failCount || 0) + 1,
      };
    }

    if (err.kind === 'quota') {
      return {
        ...s,
        status: 'cooldown' as const,
        cooldownUntil: now + cooldownMinutes * 60_000,
        lastError: err.message,
        lastErrorCode: err.statusCode,
        lastErrorAt: now,
        failCount: (s.failCount || 0) + 1,
      };
    }

    if (err.kind === 'invalid_request') {
      return {
        ...s,
        status: 'error' as const,
        lastError: err.message,
        lastErrorCode: err.statusCode,
        lastErrorAt: now,
        failCount: (s.failCount || 0) + 1,
      };
    }

    // Transient / timeout / 5xx -> short 3-minute cooldown so immediate rotation switches smoothly
    return {
      ...s,
      status: 'cooldown' as const,
      cooldownUntil: now + 3 * 60_000,
      lastError: err.message,
      lastErrorCode: err.statusCode,
      lastErrorAt: now,
      failCount: (s.failCount || 0) + 1,
    };
  });

  saveApiKeyManagerConfig({ ...cfg, slots: nextSlots });
}

export async function executeWithKeyRotation(
  req: UnifiedAiRequest
): Promise<UnifiedAiResponse> {
  const connected = await isNetworkConnected();
  if (!connected) {
    throw new AllApiKeysExhaustedError(
      0,
      'Mất kết nối mạng (Offline). Sẽ tự chuyển lại Online khi có mạng.'
    );
  }

  const cfg = loadApiKeyManagerConfig();
  const now = Date.now();

  let candidates = cfg.slots.filter(
    (s) =>
      s.enabled &&
      s.apiKey.trim().length > 5 &&
      s.status !== 'disabled' &&
      s.status !== 'error' &&
      !(s.status === 'cooldown' && (s.cooldownUntil ?? 0) > now)
  );

  if (req.imageBase64) {
    const visionCapable = candidates.filter(
      (s) => AI_PROVIDER_PRESETS[s.provider].supportsVision
    );
    if (visionCapable.length > 0) {
      candidates = visionCapable;
    }
  }

  if (candidates.length === 0) {
    throw new AllApiKeysExhaustedError(
      0,
      cfg.slots.some((s) => s.enabled && s.apiKey.trim().length > 5)
        ? 'Tất cả API Key khả dụng đều hết lượt (429/401) hoặc đang tạm nghỉ. Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng hoặc khi đặt lại key.'
        : 'Chưa có API Key nào được bật và cấu hình.'
    );
  }

  let ordered: ApiKeySlot[];
  if (cfg.routingMode === 'round_robin') {
    const start = cfg.roundRobinCursor % candidates.length;
    ordered = [...candidates.slice(start), ...candidates.slice(0, start)];
    saveApiKeyManagerConfig({ ...cfg, roundRobinCursor: (start + 1) % candidates.length });
  } else {
    ordered = [...candidates].sort((a, b) =>
      a.priority !== b.priority ? a.priority - b.priority : a.slotIndex - b.slotIndex
    );
  }

  let attempts = 0;
  let lastErrorMsg = '';
  const retryQueue: ApiKeySlot[] = [...ordered];
  let idx = 0;

  while (attempts < MAX_KEY_FAILOVER_RETRIES && retryQueue.length > 0) {
    const slot = retryQueue[idx % retryQueue.length];
    attempts += 1;
    idx += 1;
    try {
      const text = await callProviderViaProxyOrDirect(slot, {
        ...req,
        timeoutMs: req.timeoutMs ?? ONLINE_AI_TIMEOUT_MS,
      });
      recordSlotOutcome(slot.id, { ok: true }, cfg.cooldownMinutes);
      return {
        ok: true,
        text,
        provider: slot.provider,
        slotId: slot.id,
        slotIndex: slot.slotIndex,
        model: slot.model,
        attempts,
        failoverOccurred: attempts > 1,
      };
    } catch (err: unknown) {
      const classified =
        err instanceof ProviderCallError
          ? err
          : new ProviderCallError(
              err instanceof Error ? err.message : 'Lỗi không xác định',
              0,
              'transient'
            );
      lastErrorMsg = `[Khe #${slot.slotIndex} ${AI_PROVIDER_PRESETS[slot.provider].name}] ${classified.message}`;
      if (classified.kind !== 'transient' || attempts >= MAX_KEY_FAILOVER_RETRIES) {
        recordSlotOutcome(slot.id, { ok: false, err: classified }, cfg.cooldownMinutes);
        // Remove non-transient (401/429/400) slots from further retry attempts
        const rmIdx = retryQueue.findIndex((item) => item.id === slot.id);
        if (rmIdx >= 0 && classified.kind !== 'transient') {
          retryQueue.splice(rmIdx, 1);
          idx = 0;
        }
      }
    }
  }

  throw new AllApiKeysExhaustedError(
    attempts,
    `Đã thử ${attempts} lần nhưng chưa kết nối được AI Online (${lastErrorMsg}). Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng.`
  );
}

export async function testApiKeySlot(
  slot: ApiKeySlot
): Promise<{ ok: boolean; message: string; config: ApiKeyManagerConfig }> {
  const cfg = loadApiKeyManagerConfig();
  if (!slot.apiKey.trim()) {
    return { ok: false, message: 'Vui lòng nhập API Key trước khi kiểm tra.', config: cfg };
  }
  const connected = await isNetworkConnected();
  if (!connected) {
    return {
      ok: false,
      message: 'Mất kết nối mạng (Offline). Sẽ tự chuyển lại Online khi có mạng.',
      config: cfg,
    };
  }
  try {
    await callProviderViaProxyOrDirect(slot, {
      systemPrompt: 'Trả lời ngắn gọn bằng tiếng Việt.',
      userPrompt: 'Trả lời đúng 2 chữ: Sẵn sàng',
      temperature: 0.1,
      timeoutMs: ONLINE_AI_TIMEOUT_MS,
    });
    recordSlotOutcome(slot.id, { ok: true }, cfg.cooldownMinutes);
    return {
      ok: true,
      message: `${AI_PROVIDER_PRESETS[slot.provider].name} (${slot.model}) hoạt động bình thường!`,
      config: loadApiKeyManagerConfig(),
    };
  } catch (err: unknown) {
    const classified =
      err instanceof ProviderCallError
        ? err
        : new ProviderCallError(
            err instanceof Error ? err.message : 'Kết nối thất bại',
            0,
            'transient'
          );
    recordSlotOutcome(slot.id, { ok: false, err: classified }, cfg.cooldownMinutes);
    return {
      ok: false,
      message: classified.message,
      config: loadApiKeyManagerConfig(),
    };
  }
}

function extractJsonObjectSafe(raw: string): Record<string, unknown> {
  const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  const slice = first >= 0 && last > first ? cleaned.slice(first, last + 1) : cleaned;
  return JSON.parse(slice) as Record<string, unknown>;
}

export async function executeUnifiedAssistantTurn(params: {
  message: string;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
  totalRevenueToday: number;
  totalDebt: number;
  stockCount: number;
  customers: Array<Pick<Customer, 'name' | 'phone'>>;
}): Promise<{
  ok: true;
  reply: string;
  provider: AiProviderType;
  slotIndex: number;
  model: string;
  failoverOccurred: boolean;
  action: {
    type: string;
    productQuery?: string;
    songTitle?: string;
    artist?: string;
    contactName?: string;
    phone?: string;
    messageText?: string;
    appName?: string;
    query?: string;
    cityName?: string;
    askTonight?: boolean;
  };
}> {
  const customerList = params.customers
    .slice(0, 30)
    .map((c) => `${c.name} (${c.phone})`)
    .join(', ');

  const systemPrompt = `Bạn là Trợ lý AI thông minh cho chủ shop Trần Vĩ Lương (VĨ LƯƠNG BUSINESS — chuyên máy làm giày da, dây nịt, ba lô, máy chặt, máy dập, máy in nhiệt & thiết bị điện tử).
Dữ liệu hiện tại: Doanh thu hôm nay ${params.totalRevenueToday} đ, Công nợ ${params.totalDebt} đ, Kho ${params.stockCount} máy, Khách: ${customerList || 'Chưa có'}.

CHỈ trả về 1 JSON object hợp lệ (không markdown) với các khóa:
- "reply": câu trả lời tiếng Việt tự nhiên, đầy đủ, kết thúc bằng "Anh cần gì nữa không?" (trừ khi mở nhạc).
- "actionType": một trong "weather_query" | "shopping" | "play_music" | "call_contact" | "send_message" | "open_app" | "read_notifications" | "create_order" | "search_web" | "chat".
- Các khóa tùy chọn khi cần: cityName, askTonight, productQuery, songTitle, artist, contactName, phone, messageText, appName, searchQuery.`;

  const res = await executeWithKeyRotation({
    systemPrompt,
    userPrompt: `Câu hỏi mới của anh Trần Vĩ Lương: "${params.message}"`,
    history: params.history,
    expectJson: true,
    temperature: 0.4,
    timeoutMs: ONLINE_AI_TIMEOUT_MS,
  });

  let parsed: Record<string, unknown> = {};
  try {
    parsed = extractJsonObjectSafe(res.text);
  } catch {
    parsed = { reply: res.text, actionType: 'chat' };
  }

  let reply = String(parsed.reply || res.text || '').trim();
  const actionType = String(parsed.actionType || 'chat');
  if (actionType !== 'play_music' && !reply.toLowerCase().includes('anh cần gì nữa không')) {
    reply = `${reply}\n\nAnh cần gì nữa không?`;
  }

  return {
    ok: true,
    reply,
    provider: res.provider,
    slotIndex: res.slotIndex,
    model: res.model,
    failoverOccurred: res.failoverOccurred,
    action: {
      type: actionType,
      productQuery: parsed.productQuery ? String(parsed.productQuery) : undefined,
      songTitle: parsed.songTitle ? String(parsed.songTitle) : undefined,
      artist: parsed.artist ? String(parsed.artist) : undefined,
      contactName: parsed.contactName ? String(parsed.contactName) : undefined,
      phone: parsed.phone ? String(parsed.phone) : undefined,
      messageText: parsed.messageText ? String(parsed.messageText) : undefined,
      appName: parsed.appName ? String(parsed.appName) : undefined,
      query: parsed.searchQuery ? String(parsed.searchQuery) : undefined,
      cityName: parsed.cityName ? String(parsed.cityName) : undefined,
      askTonight: Boolean(parsed.askTonight),
    },
  };
}

export async function executeUnifiedOrderParse(params: {
  text?: string;
  imageBase64?: string;
  mimeType?: string;
}): Promise<{
  ok: true;
  provider: AiProviderType;
  slotIndex: number;
  order: Record<string, unknown>;
}> {
  const systemPrompt =
    'Bạn là API trích xuất đơn hàng cho VĨ LƯƠNG BUSINESS. Quy đổi giá tiền sang số nguyên VNĐ (ví dụ 5tr = 5000000). CHỈ trả về 1 JSON object hợp lệ (không markdown) với các khóa: customerName, phone, address, productName, totalPrice (number), depositAmount (number), shippingFee (number), paymentType ("cash" hoặc "transfer"), bankName, warranty, notes.';

  const userPrompt = params.text?.trim()
    ? `Phân tích đơn hàng sau thành JSON:\n${params.text}`
    : 'Trích xuất thông tin đơn hàng từ hình ảnh đính kèm thành JSON.';

  const res = await executeWithKeyRotation({
    systemPrompt,
    userPrompt,
    imageBase64: params.imageBase64,
    mimeType: params.mimeType,
    expectJson: true,
    temperature: 0.2,
    timeoutMs: ONLINE_AI_TIMEOUT_MS,
  });

  const order = extractJsonObjectSafe(res.text);
  return {
    ok: true,
    provider: res.provider,
    slotIndex: res.slotIndex,
    order,
  };
}

export interface LiveAiStatusSnapshot {
  checking: boolean;
  connected: boolean;
  ok: boolean;
  mode: 'online' | 'offline';
  quotaExhausted: boolean;
  totalKeys: number;
  activeKeyIndex: number;
  estimatedRemaining: number;
  message: string;
  checkedAt: string;
}

let lastLiveAiStatus: LiveAiStatusSnapshot = {
  checking: false,
  connected: typeof navigator === 'undefined' ? true : navigator.onLine,
  ok: typeof navigator === 'undefined' ? true : navigator.onLine,
  mode: typeof navigator === 'undefined' || navigator.onLine ? 'online' : 'offline',
  quotaExhausted: false,
  totalKeys: 1,
  activeKeyIndex: 1,
  estimatedRemaining: 48,
  message: 'Ưu tiên Online — Sẵn sàng kết nối Gemini & dịch vụ trực tuyến.',
  checkedAt: new Date().toISOString(),
};

const liveStatusListeners = new Set<(status: LiveAiStatusSnapshot) => void>();

export function getLastLiveAiStatus(): LiveAiStatusSnapshot {
  return lastLiveAiStatus;
}

export function subscribeLiveAiStatus(
  cb: (status: LiveAiStatusSnapshot) => void
): () => void {
  liveStatusListeners.add(cb);
  return () => {
    liveStatusListeners.delete(cb);
  };
}

function publishLiveAiStatus(next: LiveAiStatusSnapshot): LiveAiStatusSnapshot {
  lastLiveAiStatus = next;
  liveStatusListeners.forEach((cb) => {
    try {
      cb(next);
    } catch {
      // Ignore subscriber error
    }
  });
  return next;
}

/**
 * Checks real @capacitor/network connectivity and AI readiness (15s timeout, up to 3 retries).
 * Never forces Offline when connected === true unless all keys/endpoints fail after retries.
 */
export async function probeOnlineAiConnectivity(options?: {
  forceLiveTest?: boolean;
  resetCooldown?: boolean;
}): Promise<LiveAiStatusSnapshot> {
  const forceLiveTest = Boolean(options?.forceLiveTest);
  const resetCooldown = Boolean(options?.resetCooldown);

  await initApiKeyManagerVault();

  publishLiveAiStatus({
    ...lastLiveAiStatus,
    checking: true,
    message: forceLiveTest ? 'Đang thử kết nối lại AI Online (tối đa 15s)...' : 'Đang kiểm tra kết nối Online...',
  });

  const connected = await isNetworkConnected();
  const statsBefore = getApiKeySummaryStats();

  if (!connected) {
    return publishLiveAiStatus({
      checking: false,
      connected: false,
      ok: false,
      mode: 'offline',
      quotaExhausted: false,
      totalKeys: statsBefore.enabledCount,
      activeKeyIndex: 0,
      estimatedRemaining: 0,
      message: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
      checkedAt: new Date().toISOString(),
    });
  }

  if (resetCooldown || forceLiveTest) {
    resetAllApiKeyStatuses();
  }

  const hasClientSlots = hasConfiguredClientSlots();
  if (hasClientSlots) {
    const stats = getApiKeySummaryStats();
    if (!forceLiveTest && !stats.allExhausted && stats.activeCount > 0) {
      const totalKeys = Math.max(1, stats.enabledCount);
      const activeIdx = Math.max(1, stats.activeSlotIndex);
      const est = Math.max(1, stats.activeCount) * 48;
      return publishLiveAiStatus({
        checking: false,
        connected: true,
        ok: true,
        mode: 'online',
        quotaExhausted: false,
        totalKeys,
        activeKeyIndex: activeIdx,
        estimatedRemaining: est,
        message: `Đã kết nối - Đang chạy Online (Key #${activeIdx}/${totalKeys} - Còn ~${est} lượt)`,
        checkedAt: new Date().toISOString(),
      });
    }

    try {
      const res = await executeWithKeyRotation({
        systemPrompt: 'Trả lời ngắn gọn bằng tiếng Việt.',
        userPrompt: 'Trả lời đúng 2 chữ: Sẵn sàng',
        temperature: 0.1,
        timeoutMs: ONLINE_AI_TIMEOUT_MS,
      });
      const afterStats = getApiKeySummaryStats();
      const totalKeys = Math.max(1, afterStats.enabledCount);
      const est = Math.max(1, afterStats.activeCount) * 48;
      return publishLiveAiStatus({
        checking: false,
        connected: true,
        ok: true,
        mode: 'online',
        quotaExhausted: false,
        totalKeys,
        activeKeyIndex: res.slotIndex,
        estimatedRemaining: est,
        message: `Đã kết nối - Đang chạy Online (Key #${res.slotIndex}/${totalKeys} - Còn ~${est} lượt)`,
        checkedAt: new Date().toISOString(),
      });
    } catch {
      return publishLiveAiStatus({
        checking: false,
        connected: true,
        ok: false,
        mode: 'offline',
        quotaExhausted: true,
        totalKeys: stats.enabledCount,
        activeKeyIndex: 0,
        estimatedRemaining: 0,
        message: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
        checkedAt: new Date().toISOString(),
      });
    }
  }

  // No client slots configured yet: check web server /api/ai/health (with 15s timeout) if on web
  if (!isNativeAndroid()) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), ONLINE_AI_TIMEOUT_MS);
    try {
      const url = forceLiveTest || resetCooldown ? '/api/ai/health?reset=1' : '/api/ai/health';
      const resp = await fetch(url, { signal: controller.signal });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        status?: string;
        mode?: string;
        totalKeys?: number;
        activeKeyIndex?: number;
        estimatedRemaining?: number;
        message?: string;
      };
      const isOk = Boolean(resp.ok && data.ok && data.mode === 'online');
      if (isOk) {
        const totalKeys = Math.max(1, Number(data.totalKeys ?? 1));
        const activeKeyIndex = Math.max(1, Number(data.activeKeyIndex ?? 1));
        const estimatedRemaining = Math.max(1, Number(data.estimatedRemaining ?? 48));
        return publishLiveAiStatus({
          checking: false,
          connected: true,
          ok: true,
          mode: 'online',
          quotaExhausted: false,
          totalKeys,
          activeKeyIndex,
          estimatedRemaining,
          message: `Đã kết nối - Đang chạy Online (Key #${activeKeyIndex}/${totalKeys} - Còn ~${estimatedRemaining} lượt)`,
          checkedAt: new Date().toISOString(),
        });
      }
      return publishLiveAiStatus({
        checking: false,
        connected: true,
        ok: false,
        mode: 'offline',
        quotaExhausted: data.status === 'quota_exceeded' || data.status === 'missing_key',
        totalKeys: Number(data.totalKeys ?? 0),
        activeKeyIndex: 0,
        estimatedRemaining: 0,
        message:
          data.status === 'missing_key'
            ? 'Đã có mạng Online — Dán Gemini API Key ở trên để kích hoạt AI Online.'
            : 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
        checkedAt: new Date().toISOString(),
      });
    } catch {
      return publishLiveAiStatus({
        checking: false,
        connected: true,
        ok: false,
        mode: 'offline',
        quotaExhausted: false,
        totalKeys: 0,
        activeKeyIndex: 0,
        estimatedRemaining: 0,
        message: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      window.clearTimeout(timer);
    }
  }

  return publishLiveAiStatus({
    checking: false,
    connected: true,
    ok: false,
    mode: 'offline',
    quotaExhausted: true,
    totalKeys: 0,
    activeKeyIndex: 0,
    estimatedRemaining: 0,
    message: 'Đã có mạng Online — Nhập Gemini API Key ở trên rồi bấm "Thử kết nối lại Online".',
    checkedAt: new Date().toISOString(),
  });
}
