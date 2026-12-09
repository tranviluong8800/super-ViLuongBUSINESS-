import { App as CapApp } from '@capacitor/app';
import React, { useEffect, useRef, useState } from 'react';
import { VIETNAMESE_BANKS } from '../data/banks';
import {
  AppSettings,
  AssistantPlaceCard,
  BankAccountSaved,
  ChatMessage,
  Customer,
  GlobalErrorAlert,
  InventoryItem,
  LearnedHabits,
  NotificationItem,
  Order,
  TabId,
  VoiceOrderDraft,
} from '../types/app';
import {
  attachDoubleShakeListener,
  buildPlaceCardsFromQuery,
  buildShoppingItemsForProduct,
  createAmbientNoiseMonitor,
  detectLocalIntent,
  detectSemanticShoppingOffline,
  ensureFollowUpQuestion,
  fetchLiveWeatherVietnam,
  generateOfflineAssistantReply,
  isExactWakeWord,
  isSelfAudio,
  isStopMusicCommand,
  openDeepLink,
  playTingSound,
  requestAecMicrophone,
  resolveYouTubeVideo,
  searchOpenStreetMapPlaces,
  setGlobalSelfAudioState,
  stripAccentsLower,
} from '../utils/assistantEngine';
import {
  createUnifiedSpeechRecCtor,
  getBrowserSpeechRecCtor,
  nativeCallPhone,
  nativeOpenApp,
  nativeOpenZalo,
} from '../utils/capacitorBridge';
import { formatVND } from '../utils/format';
import {
  formatDateVietnameseSpeech,
  formatVNMoneySpeech,
  getVoiceRuntimeState,
  speakVietnamese,
  stopAllSpeech,
  subscribeVoiceRuntime,
  unlockAudioForSpeech,
  VoiceRuntimeState,
} from '../utils/tts';
import {
  applyVoiceDraftEdit,
  isVoiceOrderCreationCommand,
  parseIncomingTransferNotification,
  parseVoiceOrderDraft,
} from '../utils/voiceBusinessParser';
import { Icon3D } from './Icon3D';
import { LiquidToggle } from './LiquidControls';
import {
  AllApiKeysExhaustedError,
  executeUnifiedAssistantTurn,
  getApiKeySummaryStats,
  getLastLiveAiStatus,
  hasConfiguredClientSlots,
  initApiKeyManagerVault,
  isNetworkConnected,
  LiveAiStatusSnapshot,
  ONLINE_AI_TIMEOUT_MS,
  probeOnlineAiConnectivity,
  subscribeApiKeyManager,
  subscribeLiveAiStatus,
} from '../services/apiKeyManager';

interface TabAssistantProps {
  settings: AppSettings;
  messages: ChatMessage[];
  orders: Order[];
  customers: Customer[];
  inventory: InventoryItem[];
  savedBank: BankAccountSaved;
  notifications: NotificationItem[];
  onAddMessage: (msg: ChatMessage) => void;
  onClearChat: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onSpeakText: (text: string, onEnd?: () => void) => void;
  onReadNotifications: () => void;
  onSaveVoiceOrder: (
    payload: Omit<Order, 'id' | 'orderCode' | 'createdAt' | 'status'>
  ) => Order;
  onNavigateTab: (tab: TabId) => void;
  onOpenOrderInvoice: (
    order: Order,
    opts?: { openBluetooth?: boolean; autoSaveJpg?: boolean }
  ) => void;
  onDeleteOrder: (orderId: string) => void;
  onClearTodayNotifications: () => void;
  onReadSingleNotification: (item: NotificationItem) => void;
  learnedHabits?: LearnedHabits | null;
  externalCommand?: string | null;
  onConsumeExternalCommand?: () => void;
  onReportAppError?: (kind: GlobalErrorAlert['kind'], customMsg?: string) => void;
  onOpenSettingsApiKeyGuide?: () => void;
}

interface ActiveEmbedState {
  type: 'maps_search' | 'maps_directions' | 'youtube';
  title: string;
  embedUrl: string;
  externalUrl: string;
  deepLinkUrl?: string;
  videoId?: string;
  placeCards?: AssistantPlaceCard[];
  expanded: boolean;
}

interface YtPlayerInstance {
  playVideo?: () => void;
  pauseVideo?: () => void;
  stopVideo?: () => void;
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
  setVolume?: (volume: number) => void;
  destroy?: () => void;
}

let ytApiLoadPromise: Promise<boolean> | null = null;
function ensureYouTubeIframeApi(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  const w = window as unknown as {
    YT?: { Player?: unknown };
    onYouTubeIframeAPIReady?: () => void;
  };
  if (w.YT?.Player) return Promise.resolve(true);
  if (ytApiLoadPromise) return ytApiLoadPromise;

  ytApiLoadPromise = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src*="youtube.com/iframe_api"]'
    );
    const prevReady = w.onYouTubeIframeAPIReady;
    const timeout = window.setTimeout(() => resolve(Boolean(w.YT?.Player)), 6500);
    w.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timeout);
      prevReady?.();
      resolve(Boolean(w.YT?.Player));
    };
    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => {
        window.clearTimeout(timeout);
        resolve(false);
      };
      document.head.appendChild(script);
    }
  });
  return ytApiLoadPromise;
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: (e: {
    resultIndex: number;
    results: ArrayLike<{
      isFinal: boolean;
      0: { transcript: string };
    }>;
  }) => void;
  onerror: (e?: { error?: string }) => void;
  onend: () => void;
  start: () => void;
  stop: () => void;
}

export const TabAssistant: React.FC<TabAssistantProps> = ({
  settings,
  messages,
  orders,
  customers,
  inventory,
  savedBank,
  notifications,
  onAddMessage,
  onClearChat,
  onUpdateSettings,
  onSpeakText,
  onReadNotifications,
  onSaveVoiceOrder,
  onNavigateTab,
  onOpenOrderInvoice,
  onDeleteOrder,
  onClearTodayNotifications,
  onReadSingleNotification,
  learnedHabits,
  externalCommand,
  onConsumeExternalCommand,
  onReportAppError,
  onOpenSettingsApiKeyGuide,
}) => {
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [listening, setListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [speakingGlow, setSpeakingGlow] = useState(false);
  const [showQuickSettings, setShowQuickSettings] = useState(false);

  // YouTube IFrame & Mini Music Player state
  const [nowPlaying, setNowPlaying] = useState<{
    title: string;
    artist: string;
    videoId?: string;
  } | null>(null);
  const [musicSec, setMusicSec] = useState(0);
  const [musicPlaying, setMusicPlaying] = useState(false);
  const [musicVolume, setMusicVolume] = useState(settings.mediaVolume);
  const [activeEmbed, setActiveEmbed] = useState<ActiveEmbedState | null>(null);
  const [dismissedActions, setDismissedActions] = useState<Record<string, boolean>>({});
  const [activeOrderDraft, setActiveOrderDraft] = useState<VoiceOrderDraft | null>(null);
  const [draftEditHint, setDraftEditHint] = useState(false);
  const [aiStatus, setAiStatus] = useState<LiveAiStatusSnapshot>(() => getLastLiveAiStatus());
  const [voiceRuntime, setVoiceRuntime] = useState<VoiceRuntimeState>(() =>
    getVoiceRuntimeState()
  );

  const chatEndRef = useRef<HTMLDivElement>(null);
  const ytPlayerHostRef = useRef<HTMLDivElement>(null);
  const ytPlayerRef = useRef<YtPlayerInstance | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const wakeRecRef = useRef<BrowserSpeechRecognition | null>(null);
  const isAppForegroundRef = useRef<boolean>(
    typeof document !== 'undefined' ? !document.hidden : true
  );

  // Strict single-ting, 10s silence auto-stop, 40dB filter, 2-step media verify & audio ducking refs
  const hasPlayedStartTingRef = useRef(false);
  const isActivelyListeningRef = useRef(false);
  const receivedSpeechThisSessionRef = useRef(false);
  const silenceTimerRef = useRef<number | null>(null);
  const listenRestartTimerRef = useRef<number | null>(null);
  const wakeRestartTimerRef = useRef<number | null>(null);
  const musicWasPlayingBeforeListenRef = useRef(false);
  const ambientDbRef = useRef(45);
  const falseTriggerCountRef = useRef(0);
  const missCountRef = useRef(0);
  const twoStepWindowRef = useRef<{ active: boolean; timer: number | null }>({
    active: false,
    timer: null,
  });
  const [wakeHintBanner, setWakeHintBanner] = useState<string | null>(null);

  useEffect(() => {
    const unsub = subscribeVoiceRuntime(setVoiceRuntime);
    return () => unsub();
  }, []);

  useEffect(() => {
    const unsubLive = subscribeLiveAiStatus(setAiStatus);
    const syncSlotStats = () => {
      void probeOnlineAiConnectivity({ forceLiveTest: false });
    };

    void initApiKeyManagerVault().then(() => {
      void probeOnlineAiConnectivity({ forceLiveTest: false });
    });
    const unsubKeys = subscribeApiKeyManager(syncSlotStats);

    return () => {
      unsubLive();
      unsubKeys();
    };
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  useEffect(() => {
    setMusicVolume(settings.mediaVolume);
  }, [settings.mediaVolume]);

  useEffect(() => {
    setGlobalSelfAudioState({
      isMusicPlaying: musicPlaying,
      songTitle: nowPlaying?.title || '',
      songArtist: nowPlaying?.artist || '',
    });
  }, [musicPlaying, nowPlaying]);

  useEffect(() => {
    if (!musicPlaying) return;
    const timer = window.setInterval(() => {
      setMusicSec((prev) => (prev >= 240 ? 0 : prev + 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [musicPlaying]);

  useEffect(() => {
    const forceStopAllAudioAndMic = () => {
      if (silenceTimerRef.current) {
        window.clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      if (listenRestartTimerRef.current) {
        window.clearTimeout(listenRestartTimerRef.current);
        listenRestartTimerRef.current = null;
      }
      if (wakeRestartTimerRef.current) {
        window.clearTimeout(wakeRestartTimerRef.current);
        wakeRestartTimerRef.current = null;
      }
      if (twoStepWindowRef.current.timer) {
        window.clearTimeout(twoStepWindowRef.current.timer);
        twoStepWindowRef.current = { active: false, timer: null };
      }
      isActivelyListeningRef.current = false;
      hasPlayedStartTingRef.current = false;
      setListening(false);
      setInterimTranscript('');
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore
      }
      recognitionRef.current = null;
      try {
        wakeRecRef.current?.stop();
      } catch {
        // Ignore
      }
      wakeRecRef.current = null;
    };

    const handleVisibility = () => {
      if (document.hidden) {
        isAppForegroundRef.current = false;
        forceStopAllAudioAndMic();
        stopAllSpeech();
      } else {
        isAppForegroundRef.current = true;
      }
    };

    const handlePageHide = () => {
      isAppForegroundRef.current = false;
      forceStopAllAudioAndMic();
      stopAllSpeech();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);

    let appHandle: { remove: () => Promise<void> } | null = null;
    void CapApp.addListener('appStateChange', ({ isActive }) => {
      isAppForegroundRef.current = isActive;
      if (!isActive) {
        forceStopAllAudioAndMic();
        stopAllSpeech();
      }
    })
      .then((h) => {
        appHandle = h;
      })
      .catch(() => {});

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      void appHandle?.remove().catch(() => {});
      forceStopAllAudioAndMic();
      try {
        ytPlayerRef.current?.destroy?.();
      } catch {
        // Ignore
      }
      ytPlayerRef.current = null;
      setGlobalSelfAudioState({ isMusicPlaying: false, songTitle: '', songArtist: '' });
    };
  }, []);

  // Mount real YouTube IFrame Player API whenever activeEmbed has type === 'youtube' and videoId
  useEffect(() => {
    if (activeEmbed?.type !== 'youtube' || !activeEmbed.videoId || !ytPlayerHostRef.current) {
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy?.();
        } catch {
          // Ignore
        }
        ytPlayerRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const hostEl = ytPlayerHostRef.current;
    const vid = activeEmbed.videoId;

    void ensureYouTubeIframeApi().then((loaded) => {
      if (cancelled || !loaded || !hostEl) return;
      const w = window as unknown as {
        YT?: {
          Player: new (
            el: HTMLElement,
            opts: Record<string, unknown>
          ) => YtPlayerInstance;
        };
      };
      if (!w.YT?.Player) return;
      try {
        ytPlayerRef.current?.destroy?.();
      } catch {
        // Ignore
      }
      hostEl.innerHTML = '';
      ytPlayerRef.current = new w.YT.Player(hostEl, {
        videoId: vid,
        width: '100%',
        height: '100%',
        playerVars: {
          autoplay: 1,
          controls: 1,
          playsinline: 1,
          rel: 0,
          enablejsapi: 1,
        },
        events: {
          onReady: (ev: { target?: YtPlayerInstance }) => {
            if (cancelled) return;
            try {
              ev.target?.setVolume?.(musicVolume);
              ev.target?.playVideo?.();
              setMusicPlaying(true);
            } catch {
              // Ignore
            }
          },
          onStateChange: (ev: { data?: number }) => {
            if (cancelled) return;
            if (ev.data === 1) {
              setMusicPlaying(true);
            } else if (ev.data === 2 || ev.data === 0) {
              setMusicPlaying(false);
            }
          },
        },
      });
    });

    return () => {
      cancelled = true;
      try {
        ytPlayerRef.current?.destroy?.();
      } catch {
        // Ignore
      }
      ytPlayerRef.current = null;
    };
  }, [activeEmbed?.type, activeEmbed?.videoId]);

  // Double-shake backup trigger inside Assistant Tab
  useEffect(() => {
    if (settings.shakeAndPowerFallbackEnabled === false || !settings.assistantEnabled) return;
    return attachDoubleShakeListener(() => {
      if (!isActivelyListeningRef.current && isAppForegroundRef.current) {
        startListeningWithAnimation({ fromWakeWord: true });
      }
    });
  }, [settings.shakeAndPowerFallbackEnabled, settings.assistantEnabled]);

  useEffect(() => {
    if (externalCommand && externalCommand.trim()) {
      const cmd = externalCommand;
      onConsumeExternalCommand?.();
      handleSend(cmd);
    }
  }, [externalCommand]);

  const sendYouTubeCommand = (func: string, args: unknown = '') => {
    try {
      const player = ytPlayerRef.current as Record<string, ((...a: unknown[]) => void) | undefined> | null;
      if (player && typeof player[func] === 'function') {
        const argList = Array.isArray(args) ? args : args === '' ? [] : [args];
        player[func]?.(...argList);
        return;
      }
    } catch {
      // Fallback below
    }
  };

  const applyAudioDucking = (duck: boolean, pauseTemporarily = false) => {
    if (duck) {
      if (musicPlaying) {
        const duckVol = Math.max(5, Math.round(musicVolume * 0.2));
        sendYouTubeCommand('setVolume', [duckVol]);
        if (pauseTemporarily) {
          musicWasPlayingBeforeListenRef.current = true;
          sendYouTubeCommand('pauseVideo');
        }
      }
    } else {
      sendYouTubeCommand('setVolume', [musicVolume]);
      if (musicWasPlayingBeforeListenRef.current) {
        musicWasPlayingBeforeListenRef.current = false;
        sendYouTubeCommand('playVideo');
      }
    }
  };

  const stopMusicCompletely = () => {
    musicWasPlayingBeforeListenRef.current = false;
    setMusicPlaying(false);
    setNowPlaying(null);
    setActiveEmbed(null);
    sendYouTubeCommand('stopVideo');
    try {
      ytPlayerRef.current?.destroy?.();
    } catch {
      // Ignore
    }
    ytPlayerRef.current = null;
    setGlobalSelfAudioState({ isMusicPlaying: false, songTitle: '', songArtist: '' });
  };

  const stopListening = () => {
    if (silenceTimerRef.current) {
      window.clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (listenRestartTimerRef.current) {
      window.clearTimeout(listenRestartTimerRef.current);
      listenRestartTimerRef.current = null;
    }
    isActivelyListeningRef.current = false;
    hasPlayedStartTingRef.current = false;
    try {
      recognitionRef.current?.stop();
    } catch {
      // Ignore
    }
    recognitionRef.current = null;
    setListening(false);
    setInterimTranscript('');
    applyAudioDucking(false);
  };

  // Passive Wake Word Listener ("OK Trợ lý") — 40dB ambient noise filter + 2-step media guard + zero false tings
  useEffect(() => {
    const wakeActive = Boolean(settings.wakeWordEnabled || settings.backgroundAssistantEverywhere);
    if (!wakeActive || !settings.assistantEnabled || listening) {
      if (wakeRestartTimerRef.current) {
        window.clearTimeout(wakeRestartTimerRef.current);
        wakeRestartTimerRef.current = null;
      }
      try {
        wakeRecRef.current?.stop();
      } catch {
        // Ignore
      }
      wakeRecRef.current = null;
      return;
    }

    const SpeechRec = getBrowserSpeechRecCtor();

    if (!SpeechRec) return;

    let cancelled = false;
    const antiSelf = settings.antiSelfAudioEnabled !== false;
    const baseMinDb = settings.noiseFilterMinDb ?? 40;
    const sensitivityBoost = settings.micSensitivityBoostPercent ?? 0;
    const effectiveMinDb = Math.max(22, Math.min(58, baseMinDb - Math.round(sensitivityBoost * 0.25)));

    const noiseMon = createAmbientNoiseMonitor((db) => {
      ambientDbRef.current = db;
    });

    const recordFalseTrigger = () => {
      const nextCount = falseTriggerCountRef.current + 1;
      falseTriggerCountRef.current = nextCount;
      if (nextCount >= 3) {
        falseTriggerCountRef.current = 0;
        const nextBoost = Math.max(-40, (settings.micSensitivityBoostPercent ?? 0) - 20);
        onUpdateSettings({ micSensitivityBoostPercent: nextBoost });
        const notice = 'Em nghe nhầm nhiều quá, em giảm độ nhạy xuống rồi anh';
        setWakeHintBanner(notice);
        if (settings.assistantReadAloud) onSpeakText(notice);
      }
    };

    const startPassiveWake = async () => {
      if (cancelled) return;
      if (antiSelf && musicPlaying) {
        await requestAecMicrophone();
      }
      if (cancelled) return;

      try {
        const wakeRec = new SpeechRec();
        wakeRec.lang = 'vi-VN';
        wakeRec.continuous = true;
        wakeRec.interimResults = true;
        wakeRec.onresult = (event) => {
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const phrase = event.results[i][0]?.transcript || '';
            const exactWake = isExactWakeWord(phrase);

            // Reject low ambient background noise (< 40dB adjusted by sensitivity)
            if (ambientDbRef.current < effectiveMinDb && !exactWake) {
              continue;
            }

            // When own music / TV media is active, use strict 2-step confirmation (NO ting on step 1!)
            if (antiSelf && musicPlaying) {
              if (isStopMusicCommand(phrase) && event.results[i].isFinal) {
                falseTriggerCountRef.current = 0;
                if (twoStepWindowRef.current.timer) {
                  window.clearTimeout(twoStepWindowRef.current.timer);
                  twoStepWindowRef.current = { active: false, timer: null };
                }
                try {
                  wakeRec.stop();
                } catch {
                  // Ignore
                }
                stopMusicCompletely();
                onAddMessage({
                  id: `msg-${Date.now()}-stopmusic`,
                  role: 'assistant',
                  text: 'Đã dừng phát nhạc theo yêu cầu của anh Lương.',
                  timestamp: new Date().toISOString(),
                });
                break;
              }

              // If inside 2-step verification window waiting for real follow-up command #2
              if (twoStepWindowRef.current.active && event.results[i].isFinal) {
                const candidate = phrase.replace(/.*?ok\s*trợ\s*lý[,.\s]*/i, '').trim();
                if (candidate.length >= 4 && !isSelfAudio(candidate, nowPlaying)) {
                  if (twoStepWindowRef.current.timer) window.clearTimeout(twoStepWindowRef.current.timer);
                  twoStepWindowRef.current = { active: false, timer: null };
                  falseTriggerCountRef.current = 0;
                  try {
                    wakeRec.stop();
                  } catch {
                    // Ignore
                  }
                  applyAudioDucking(true, true);
                  if (!hasPlayedStartTingRef.current) {
                    hasPlayedStartTingRef.current = true;
                    playTingSound(settings.tingSoundEnabled !== false, settings.assistantVolume, 'bắt đầu nghe');
                    navigator.vibrate?.(30);
                  }
                  window.setTimeout(() => {
                    hasPlayedStartTingRef.current = false;
                    applyAudioDucking(false);
                    handleSend(candidate);
                  }, 300);
                  break;
                }
                continue;
              }

              if (!exactWake) {
                continue;
              }

              const afterWakeDuringMusic = phrase.replace(/.*?ok\s*trợ\s*lý[,.\s]*/i, '').trim();
              if (!afterWakeDuringMusic && !twoStepWindowRef.current.active) {
                // Step 1 of 2-step media confirmation: stay 100% silent, wait 3.5s for real follow-up command #2
                twoStepWindowRef.current.active = true;
                twoStepWindowRef.current.timer = window.setTimeout(() => {
                  twoStepWindowRef.current = { active: false, timer: null };
                  recordFalseTrigger();
                }, 3500);
                continue;
              }
            }

            // Reject near-matches or quiet ambient speech when not exact wake word
            if (!exactWake) {
              if (event.results[i].isFinal && /\b(ok|o ke|tro ly)\b/i.test(stripAccentsLower(phrase))) {
                recordFalseTrigger();
              }
              continue;
            }

            // Passed exact "OK Trợ lý" + ambient threshold!
            if (ambientDbRef.current < Math.max(20, effectiveMinDb - 8)) {
              recordFalseTrigger();
              continue;
            }

            falseTriggerCountRef.current = 0;
            missCountRef.current = 0;
            if (twoStepWindowRef.current.timer) {
              window.clearTimeout(twoStepWindowRef.current.timer);
              twoStepWindowRef.current = { active: false, timer: null };
            }

            try {
              wakeRec.stop();
            } catch {
              // Ignore
            }
            const afterWake = phrase.replace(/.*?ok\s*trợ\s*lý[,.\s]*/i, '').trim();

            if (musicPlaying) {
              applyAudioDucking(true, true);
            }

            if (!hasPlayedStartTingRef.current) {
              hasPlayedStartTingRef.current = true;
              playTingSound(
                settings.tingSoundEnabled !== false,
                settings.assistantVolume,
                'bắt đầu nghe'
              );
              navigator.vibrate?.(30);
            }

            if (afterWake.length > 3 && event.results[i].isFinal) {
              hasPlayedStartTingRef.current = false;
              if (isStopMusicCommand(afterWake)) {
                stopMusicCompletely();
                onAddMessage({
                  id: `msg-${Date.now()}-stopmusic`,
                  role: 'assistant',
                  text: 'Đã dừng phát nhạc theo yêu cầu của anh Lương.',
                  timestamp: new Date().toISOString(),
                });
              } else {
                window.setTimeout(() => {
                  applyAudioDucking(false);
                  handleSend(afterWake);
                }, musicPlaying ? 900 : 100);
              }
            } else {
              window.setTimeout(() => {
                startListeningWithAnimation({ fromWakeWord: true });
              }, musicPlaying ? 950 : 50);
            }
            break;
          }
        };
        wakeRec.onerror = () => {};
        wakeRec.onend = () => {
          if (
            !cancelled &&
            wakeActive &&
            !isActivelyListeningRef.current &&
            isAppForegroundRef.current &&
            !document.hidden
          ) {
            wakeRestartTimerRef.current = window.setTimeout(() => {
              try {
                if (
                  !cancelled &&
                  !isActivelyListeningRef.current &&
                  isAppForegroundRef.current &&
                  !document.hidden
                ) {
                  wakeRec.start();
                }
              } catch {
                // Ignore restart errors without ever playing ting
              }
            }, 600);
          }
        };
        wakeRec.start();
        wakeRecRef.current = wakeRec;
      } catch {
        // Ignore if mic permission not granted yet
      }
    };

    startPassiveWake();

    return () => {
      cancelled = true;
      noiseMon.stop();
      if (twoStepWindowRef.current.timer) {
        window.clearTimeout(twoStepWindowRef.current.timer);
        twoStepWindowRef.current = { active: false, timer: null };
      }
      if (wakeRestartTimerRef.current) {
        window.clearTimeout(wakeRestartTimerRef.current);
        wakeRestartTimerRef.current = null;
      }
      try {
        wakeRecRef.current?.stop();
      } catch {
        // Ignore
      }
    };
  }, [
    settings.wakeWordEnabled,
    settings.backgroundAssistantEverywhere,
    settings.assistantEnabled,
    settings.antiSelfAudioEnabled,
    settings.micSensitivityBoostPercent,
    settings.noiseFilterMinDb,
    listening,
    musicPlaying,
  ]);

  const triggerPlayMusic = async (title: string, artist: string, initialVideoId?: string) => {
    const query = `${title} ${artist}`.trim();
    let resolvedId = initialVideoId;
    if (!resolvedId) {
      const lookup = await resolveYouTubeVideo(query);
      if (lookup?.videoId) {
        resolvedId = lookup.videoId;
      }
    }

    const embedUrl = resolvedId
      ? `https://www.youtube.com/embed/${resolvedId}?autoplay=1&enablejsapi=1&rel=0`
      : `https://www.youtube.com/embed?listType=search&list=${encodeURIComponent(query)}&autoplay=1&enablejsapi=1`;

    const watchUrl = resolvedId
      ? `https://www.youtube.com/watch?v=${resolvedId}`
      : `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    const appDeepLink = resolvedId
      ? `vnd.youtube://watch?v=${resolvedId}`
      : `vnd.youtube://results?search_query=${encodeURIComponent(query)}`;

    setNowPlaying({ title, artist, videoId: resolvedId });
    setMusicSec(0);
    setMusicPlaying(true);
    setGlobalSelfAudioState({ isMusicPlaying: true, songTitle: title, songArtist: artist });
    setActiveEmbed({
      type: 'youtube',
      title: `Đang phát: ${title} — ${artist}`,
      embedUrl,
      externalUrl: watchUrl,
      deepLinkUrl: appDeepLink,
      videoId: resolvedId,
      expanded: false,
    });
  };

  const togglePlayPauseMusic = () => {
    if (musicPlaying) {
      musicWasPlayingBeforeListenRef.current = false;
      setMusicPlaying(false);
      sendYouTubeCommand('pauseVideo');
      setGlobalSelfAudioState({ isMusicPlaying: false });
    } else {
      setMusicPlaying(true);
      sendYouTubeCommand('playVideo');
      setGlobalSelfAudioState({ isMusicPlaying: true });
    }
  };

  const handleNextSong = () => {
    const playlist = [
      { title: 'Anh Nhớ Em', artist: 'Tuấn Hưng', videoId: '18fK4lQ2y2M' },
      { title: 'Tìm Lại Bầu Trời', artist: 'Tuấn Hưng', videoId: 'U9H8y8l2S6c' },
      { title: 'Liên Khúc Nhạc Bolero Trữ Tình', artist: 'Nhiều Ca Sĩ', videoId: '7X8II6J-6mU' },
    ];
    const currIdx = playlist.findIndex((p) => p.title === nowPlaying?.title);
    const next = playlist[(currIdx + 1) % playlist.length];
    void triggerPlayMusic(next.title, next.artist, next.videoId);
  };

  const speakAndGlow = (text: string, autoFollowUp = false) => {
    setSpeakingGlow(true);
    onSpeakText(text, () => {
      setSpeakingGlow(false);
      if (
        autoFollowUp &&
        settings.assistantEnabled &&
        !musicPlaying &&
        isAppForegroundRef.current &&
        !document.hidden
      ) {
        window.setTimeout(() => {
          if (
            !isActivelyListeningRef.current &&
            isAppForegroundRef.current &&
            !document.hidden
          ) {
            startListeningWithAnimation({ continuousFollowUp: true });
          }
        }, 250);
      }
    });
    window.setTimeout(() => {
      setSpeakingGlow(false);
    }, Math.min(8000, Math.max(1800, text.length * 52)));
  };

  const buildOrderPayloadFromDraft = (
    draft: VoiceOrderDraft
  ): Omit<Order, 'id' | 'orderCode' | 'createdAt' | 'status'> => {
    const remainingAmount = Math.max(
      0,
      draft.totalPrice + draft.shippingFee - draft.depositAmount
    );
    const matchedBank =
      VIETNAMESE_BANKS.find(
        (b) =>
          (draft.bankName &&
            stripAccentsLower(b.shortName).includes(stripAccentsLower(draft.bankName))) ||
          b.id === savedBank.bankId
      ) || VIETNAMESE_BANKS[0];

    const usesTransfer = draft.depositMethod === 'transfer' || draft.remainingMethod === 'transfer';

    return {
      customerName: draft.customerName || 'Khách mới',
      phone: draft.phone || '0900000000',
      address: draft.address || '',
      productName: draft.productName || 'Máy',
      productImage: draft.productImage,
      totalPrice: draft.totalPrice,
      depositAmount: draft.depositAmount,
      depositMethod: draft.depositMethod,
      shippingFee: draft.shippingFee,
      remainingAmount,
      remainingMethod: draft.remainingMethod,
      deliveryDate: draft.deliveryDate,
      bankId: usesTransfer ? matchedBank.id : undefined,
      bankName: usesTransfer ? draft.bankName || matchedBank.shortName : undefined,
      bankAccountNumber: usesTransfer ? draft.bankAccountNumber || savedBank.accountNumber : undefined,
      bankAccountOwner: usesTransfer ? draft.bankAccountOwner || savedBank.accountOwner : undefined,
      paymentDeposit:
        draft.depositAmount > 0
          ? draft.depositMethod === 'transfer'
            ? {
                method: 'transfer',
                amount: draft.depositAmount,
                bankName: draft.bankName || matchedBank.shortName,
                bankCode: matchedBank.code,
                bankLogo: matchedBank.logo,
                accountNumber: draft.bankAccountNumber || savedBank.accountNumber,
                accountName: draft.bankAccountOwner || savedBank.accountOwner,
              }
            : { method: 'cash', amount: draft.depositAmount }
          : undefined,
      paymentRemaining:
        remainingAmount > 0
          ? draft.remainingMethod === 'transfer'
            ? {
                method: 'transfer',
                amount: remainingAmount,
                bankName: draft.bankName || matchedBank.shortName,
                bankCode: matchedBank.code,
                bankLogo: matchedBank.logo,
                accountNumber: draft.bankAccountNumber || savedBank.accountNumber,
                accountName: draft.bankAccountOwner || savedBank.accountOwner,
              }
            : { method: 'cash', amount: remainingAmount }
          : undefined,
      warranty: draft.warranty,
      notes: draft.notes,
    };
  };

  const commitVoiceOrderDraft = (draft: VoiceOrderDraft, msgId?: string) => {
    const payload = buildOrderPayloadFromDraft(draft);
    const saved = onSaveVoiceOrder(payload);
    if (msgId) {
      setDismissedActions((p) => ({ ...p, [msgId]: true }));
    }
    setActiveOrderDraft(null);
    setDraftEditHint(false);

    const speech = `Đã lưu đơn cho ${saved.customerName} rồi anh, còn lại ${formatVNMoneySpeech(
      saved.remainingAmount
    )}, anh có muốn in phiếu hoặc lưu JPG không?`;

    onAddMessage({
      id: `msg-${Date.now()}-saved-ord`,
      role: 'assistant',
      text: `Đã lưu đơn #${saved.orderCode} cho ${saved.customerName} (${saved.productName}) — Tổng: ${formatVND(
        saved.totalPrice
      )}, Còn lại: ${formatVND(saved.remainingAmount)}.`,
      timestamp: new Date().toISOString(),
      savedOrderSummary: {
        orderId: saved.id,
        orderCode: saved.orderCode,
        customerName: saved.customerName,
        remainingAmount: saved.remainingAmount,
      },
    });
    if (settings.assistantReadAloud) speakAndGlow(speech);
  };

  const pushVoiceDraftPrompt = (draft: VoiceOrderDraft) => {
    setActiveOrderDraft(draft);

    if (draft.missingFields.length > 0 && (draft.totalPrice <= 0 || !draft.productName)) {
      const missingParts: string[] = [];
      if (!draft.customerName) missingParts.push('tên khách');
      if (!draft.productName) missingParts.push('tên máy');
      if (draft.totalPrice <= 0) missingParts.push('giá bao nhiêu');
      if (draft.depositAmount <= 0 && !draft.depositExplicitNone) missingParts.push('cọc bao nhiêu');

      const question = `Máy ${draft.productName || '...'} cho ${draft.customerName || 'khách'} — ${
        draft.totalPrice <= 0
          ? `giá bao nhiêu anh? ${draft.depositAmount <= 0 && !draft.depositExplicitNone ? 'Cọc bao nhiêu?' : ''}`
          : `anh bổ sung giúp em: ${missingParts.join(', ')} ạ.`
      }`;

      onAddMessage({
        id: `msg-${Date.now()}-draft-ask`,
        role: 'assistant',
        text: question.trim(),
        timestamp: new Date().toISOString(),
        pendingOrderDraft: draft,
      });
      if (settings.assistantReadAloud) speakAndGlow(question);
      return;
    }

    // Part 2 Habit Prompt: When deposit was omitted in voice command and commonDeposit is learned
    if (
      draft.missingFields.includes('depositAmount') &&
      !draft.depositExplicitNone &&
      draft.depositAmount <= 0 &&
      learnedHabits?.commonDeposit
    ) {
      const habitDep = learnedHabits.commonDeposit.amount;
      const askHabit = `Đơn hàng: ${draft.customerName || 'Khách mới'}, ${draft.productName}, giá ${formatVNMoneySpeech(
        draft.totalPrice
      )}. Anh cọc ${formatVNMoneySpeech(habitDep)} như mọi lần hả anh?`;
      onAddMessage({
        id: `msg-${Date.now()}-draft-habit`,
        role: 'assistant',
        text: `${askHabit}\n(Bấm nút "Cọc ${formatVND(habitDep)} như mọi lần" hoặc nói "Đúng" / nhập số tiền cọc khác)`,
        timestamp: new Date().toISOString(),
        pendingOrderDraft: draft,
      });
      if (settings.assistantReadAloud) speakAndGlow(askHabit);
      return;
    }

    const depText =
      draft.depositAmount > 0
        ? `cọc ${formatVNMoneySpeech(draft.depositAmount)}${
            draft.depositMethod === 'transfer' ? ' chuyển khoản' : ' tiền mặt'
          }`
        : 'không cọc';
    const spoken = `Đơn hàng: ${draft.customerName || 'Khách mới'}, ${draft.productName}, giá ${formatVNMoneySpeech(
      draft.totalPrice
    )}, ${depText}, giao ${formatDateVietnameseSpeech(draft.deliveryDate)}. Đúng không anh?`;

    onAddMessage({
      id: `msg-${Date.now()}-draft`,
      role: 'assistant',
      text: `Xác nhận tạo đơn hàng:\n• Khách: ${draft.customerName}${draft.phone ? ` (${draft.phone})` : ''}\n• Máy: ${draft.productName}\n• Tổng giá: ${formatVND(draft.totalPrice)} · ${draft.depositAmount > 0 ? `Cọc: ${formatVND(draft.depositAmount)}` : 'Không cọc'} · Giao: ${draft.deliveryDate}`,
      timestamp: new Date().toISOString(),
      pendingOrderDraft: draft,
    });
    if (settings.assistantReadAloud) speakAndGlow(spoken);
  };

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || loading || !settings.assistantEnabled) return;
    setInput('');

    const userMsg: ChatMessage = {
      id: `msg-${Date.now()}-u`,
      role: 'user',
      text,
      timestamp: new Date().toISOString(),
    };
    onAddMessage(userMsg);

    const lowerClean = stripAccentsLower(text.replace(/^ok\s*trợ\s*lý[,.\s]*/i, '').trim());

    // 1. MULTI-TURN VOICE ORDER DRAFT HANDLING (Part 1)
    if (activeOrderDraft) {
      if (
        lowerClean === 'huy' ||
        lowerClean === 'huy don' ||
        lowerClean.includes('huy tao don')
      ) {
        setActiveOrderDraft(null);
        setDraftEditHint(false);
        const cancelTxt = 'Đã hủy đơn nháp anh Lương nhé.';
        onAddMessage({
          id: `msg-${Date.now()}-cancel`,
          role: 'assistant',
          text: cancelTxt,
          timestamp: new Date().toISOString(),
        });
        if (settings.assistantReadAloud) speakAndGlow(cancelTxt);
        return;
      }

      if (
        activeOrderDraft.missingFields.includes('depositAmount') &&
        learnedHabits?.commonDeposit &&
        (lowerClean === 'dung' ||
          lowerClean === 'dung roi' ||
          lowerClean === 'co' ||
          lowerClean === 'ok' ||
          lowerClean.includes('nhu moi lan')) &&
        activeOrderDraft.totalPrice > 0 &&
        activeOrderDraft.productName
      ) {
        const applied: VoiceOrderDraft = {
          ...activeOrderDraft,
          depositAmount: learnedHabits.commonDeposit.amount,
          missingFields: activeOrderDraft.missingFields.filter((f) => f !== 'depositAmount'),
        };
        pushVoiceDraftPrompt(applied);
        return;
      }

      if (
        (lowerClean === 'dung' ||
          lowerClean === 'dung roi' ||
          lowerClean === 'ok' ||
          lowerClean === 'luu' ||
          lowerClean === 'luu don' ||
          lowerClean === 'dung luu don') &&
        activeOrderDraft.totalPrice > 0 &&
        activeOrderDraft.productName
      ) {
        commitVoiceOrderDraft(activeOrderDraft);
        return;
      }

      const editRes = applyVoiceDraftEdit(text, activeOrderDraft, customers, inventory);
      if (editRes) {
        setDraftEditHint(false);
        onAddMessage({
          id: `msg-${Date.now()}-draft-edit`,
          role: 'assistant',
          text: `${editRes.summary}. Anh kiểm tra lại thông tin mới bên dưới:`,
          timestamp: new Date().toISOString(),
          pendingOrderDraft: editRes.updated,
        });
        setActiveOrderDraft(editRes.updated);
        if (settings.assistantReadAloud) {
          speakAndGlow(`${editRes.summary}, đúng chưa anh?`);
        }
        return;
      }

      if (activeOrderDraft.missingFields.length > 0 || draftEditHint) {
        const merged = parseVoiceOrderDraft(text, customers, inventory, savedBank, activeOrderDraft);
        if (merged) {
          setDraftEditHint(false);
          pushVoiceDraftPrompt(merged);
          return;
        }
      }
    }

    if (isVoiceOrderCreationCommand(text)) {
      const parsedDraft = parseVoiceOrderDraft(text, customers, inventory, savedBank, null);
      if (parsedDraft) {
        pushVoiceDraftPrompt(parsedDraft);
        return;
      }
    }

    // Run local deterministic Intent Engine first for instant offline/device actions
    const localIntent = detectLocalIntent(text, customers);

    // Part 4: Read Today's Notification History chronologically + sum bank transfers
    if (localIntent?.kind === 'read_today_notifications') {
      const todayIso = new Date().toISOString().slice(0, 10);
      const todayItems = [...notifications]
        .filter((n) => n.timestamp.slice(0, 10) === todayIso)
        .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      if (todayItems.length === 0) {
        const emptyMsg = 'Hôm nay chưa có thông báo mới nào anh Lương nhé.';
        onAddMessage({
          id: `msg-${Date.now()}-todaynotif`,
          role: 'assistant',
          text: emptyMsg,
          timestamp: new Date().toISOString(),
        });
        if (settings.assistantReadAloud) speakAndGlow(emptyMsg);
        return;
      }

      const totalBankIn = todayItems.reduce((sum, n) => {
        const parsedTx = parseIncomingTransferNotification(n, customers);
        return sum + (parsedTx && parsedTx.source === 'bank' ? parsedTx.amount : 0);
      }, 0);

      const spokenList = todayItems
        .map((n, idx) => {
          const timeStr = new Date(n.timestamp).toLocaleTimeString('vi-VN', {
            hour: '2-digit',
            minute: '2-digit',
          });
          return `Thông báo ${idx + 1}, lúc ${timeStr}, từ ${n.appName}, ${n.sender}: ${n.message}.`;
        })
        .join(' ');
      const totalSpeech =
        totalBankIn > 0
          ? ` Tổng tiền chuyển khoản nhận được hôm nay là ${formatVNMoneySpeech(totalBankIn)}.`
          : '';
      const fullSpeech = `Hôm nay anh có ${todayItems.length} thông báo. ${spokenList}${totalSpeech}`;

      onAddMessage({
        id: `msg-${Date.now()}-todaynotif`,
        role: 'assistant',
        text: `Tổng hợp ${todayItems.length} thông báo hôm nay${totalBankIn > 0 ? ` · Tổng tiền CK nhận: ${formatVND(totalBankIn)}` : ''}:`,
        timestamp: new Date().toISOString(),
        todayNotificationsSummary: {
          items: todayItems,
          totalBankIn,
        },
      });
      if (settings.assistantReadAloud) speakAndGlow(fullSpeech);
      return;
    }

    // Part 6: Tab Navigation
    if (localIntent?.kind === 'navigate_tab') {
      const reply = `Đang mở tab ${localIntent.label} cho anh Lương.`;
      onNavigateTab(localIntent.tab);
      onAddMessage({
        id: `msg-${Date.now()}-nav`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        actionSummary: `Đã chuyển sang ${localIntent.label}`,
      });
      if (settings.assistantReadAloud) speakAndGlow(reply);
      return;
    }

    // Part 6: Search Customer Orders
    if (localIntent?.kind === 'search_orders') {
      const q = stripAccentsLower(localIntent.customerQuery).replace(/^(anh|chi|chu|bac|em|co)\s+/i, '');
      const matched = orders.filter(
        (o) =>
          stripAccentsLower(o.customerName).includes(q) ||
          stripAccentsLower(o.orderCode).includes(q) ||
          o.phone.includes(q)
      );
      const reply =
        matched.length > 0
          ? `Tìm thấy ${matched.length} đơn hàng của "${localIntent.customerQuery}":`
          : `Không tìm thấy đơn hàng nào của "${localIntent.customerQuery}".`;
      onAddMessage({
        id: `msg-${Date.now()}-findord`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        matchingOrders: matched.slice(0, 6),
      });
      if (settings.assistantReadAloud) speakAndGlow(reply);
      return;
    }

    // Part 6: Delete Order with explicit confirmation
    if (localIntent?.kind === 'delete_order_request') {
      const q = stripAccentsLower(localIntent.customerQuery).replace(/^(anh|chi|chu|bac|em|co)\s+/i, '');
      const target = orders.find(
        (o) =>
          stripAccentsLower(o.customerName).includes(q) ||
          stripAccentsLower(o.orderCode).includes(q)
      );
      if (!target) {
        const notFound = `Không tìm thấy đơn hàng nào khớp với "${localIntent.customerQuery}" để xóa.`;
        onAddMessage({
          id: `msg-${Date.now()}-delnf`,
          role: 'assistant',
          text: notFound,
          timestamp: new Date().toISOString(),
        });
        if (settings.assistantReadAloud) speakAndGlow(notFound);
        return;
      }
      const ask = `Anh có chắc chắn muốn xóa đơn #${target.orderCode} của ${target.customerName} (${target.productName}) không?`;
      onAddMessage({
        id: `msg-${Date.now()}-delconfirm`,
        role: 'assistant',
        text: ask,
        timestamp: new Date().toISOString(),
        pendingDeleteOrder: {
          orderId: target.id,
          orderCode: target.orderCode,
          customerName: target.customerName,
          productName: target.productName,
        },
      });
      if (settings.assistantReadAloud) speakAndGlow(ask);
      return;
    }

    // Part 6: Offline Instant Business Q&A (Revenue, Stock, Debt, Customer Purchase Count)
    if (localIntent?.kind === 'business_qa') {
      const answer = generateOfflineAssistantReply(text, { orders, customers, inventory });
      onAddMessage({
        id: `msg-${Date.now()}-bqa`,
        role: 'assistant',
        text: answer,
        timestamp: new Date().toISOString(),
        actionSummary: 'Dữ liệu thực tế cửa hàng VĨ LƯƠNG BUSINESS',
      });
      if (settings.assistantReadAloud) speakAndGlow(answer, true);
      return;
    }

    if (localIntent?.kind === 'stop_music') {
      stopMusicCompletely();
      const reply = 'Đã dừng phát nhạc theo yêu cầu của anh Lương.';
      onAddMessage({
        id: `msg-${Date.now()}-stopmusic`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        actionSummary: 'Đã tắt nhạc',
      });
      if (settings.assistantReadAloud) speakAndGlow(reply, false);
      return;
    }

    if (localIntent?.kind === 'weather_query') {
      setLoading(true);
      try {
        const weatherReply = await fetchLiveWeatherVietnam(
          localIntent.locationLabel,
          localIntent.rawQuery
        );
        onAddMessage({
          id: `msg-${Date.now()}-w`,
          role: 'assistant',
          text: weatherReply,
          timestamp: new Date().toISOString(),
          actionSummary: 'Thời tiết trực tiếp',
        });
        speakVietnamese(weatherReply, {
          volume: settings.assistantVolume,
          persona: settings.voicePersona,
          enabled: true,
          interrupt: true,
        });
      } catch (err: unknown) {
        const errMsg =
          err instanceof Error && err.message
            ? `Không lấy được dữ liệu thời tiết lúc này: ${err.message}. Anh kiểm tra lại mạng hoặc OpenWeather Key trong Cài đặt nhé.`
            : 'Không lấy được dữ liệu thời tiết lúc này. Anh kiểm tra lại kết nối mạng nhé.';
        onAddMessage({
          id: `msg-${Date.now()}-werr`,
          role: 'assistant',
          text: errMsg,
          timestamp: new Date().toISOString(),
          actionSummary: 'Lỗi tải thời tiết',
        });
        speakVietnamese(errMsg, {
          volume: settings.assistantVolume,
          persona: settings.voicePersona,
          enabled: true,
          interrupt: true,
        });
      } finally {
        setLoading(false);
      }
      return;
    }

    if (localIntent?.kind === 'open_app') {
      const appRes = await nativeOpenApp(localIntent.appName);
      const reply = appRes.note;
      onAddMessage({
        id: `msg-${Date.now()}-app`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        actionSummary: reply,
      });
      if (settings.assistantReadAloud) speakAndGlow(reply);
      return;
    }

    if (localIntent?.kind === 'send_message') {
      const reply = `Em đã soạn tin nhắn cho ${localIntent.contactName}. Anh kiểm tra rồi bấm Gửi nhé:`;
      onAddMessage({
        id: `msg-${Date.now()}-a`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        pendingMessage: {
          contactName: localIntent.contactName,
          phone: localIntent.phone,
          channel: localIntent.channel,
          text: localIntent.messageText,
        },
      });
      if (settings.assistantReadAloud) speakAndGlow(reply);
      return;
    }

    if (localIntent?.kind === 'call_contact') {
      const reply = localIntent.phone
        ? `Đã tìm thấy ${localIntent.contactName} (${localIntent.phone}). Bấm Gọi để kết nối ngay:`
        : `Chưa thấy số của ${localIntent.contactName} trong danh bạ. Anh nhập số bên dưới để gọi nhé:`;
      onAddMessage({
        id: `msg-${Date.now()}-a`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        pendingCall: {
          contactName: localIntent.contactName,
          phone: localIntent.phone,
        },
      });
      if (settings.assistantReadAloud) speakAndGlow(reply);
      return;
    }

    if (localIntent?.kind === 'maps_directions') {
      const reply = `Đang mở bản đồ chỉ đường tới ${localIntent.destination} ngay bên dưới:`;
      setActiveEmbed({
        type: 'maps_directions',
        title: `Chỉ đường tới ${localIntent.destination}`,
        embedUrl: localIntent.embedUrl,
        externalUrl: localIntent.mapsUrl,
        deepLinkUrl: `comgooglemaps://?daddr=${encodeURIComponent(localIntent.destination)}`,
        expanded: true,
      });
      onAddMessage({
        id: `msg-${Date.now()}-a`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        embedType: 'maps_directions',
        embedUrl: localIntent.embedUrl,
        embedDestination: localIntent.destination,
      });
      if (settings.assistantReadAloud) speakAndGlow(reply);
      return;
    }

    if (localIntent?.kind === 'maps_search') {
      setLoading(true);
      try {
        const connected = await isNetworkConnected();
        const osmPlaces = connected
          ? await searchOpenStreetMapPlaces(localIntent.query)
          : [];
        const cards = buildPlaceCardsFromQuery(localIntent.query, osmPlaces);
        const reply = `OK, sau đây là những địa điểm gợi ý từ OpenStreetMap cho "${localIntent.query}":`;
        setActiveEmbed({
          type: 'maps_search',
          title: `Kết quả: ${localIntent.query}`,
          embedUrl: localIntent.embedUrl,
          externalUrl: localIntent.mapsUrl,
          deepLinkUrl: `geo:0,0?q=${encodeURIComponent(localIntent.query)}`,
          placeCards: cards,
          expanded: true,
        });
        onAddMessage({
          id: `msg-${Date.now()}-a`,
          role: 'assistant',
          text: reply,
          timestamp: new Date().toISOString(),
          embedType: 'maps_search',
          placeCards: cards,
          webQuery: localIntent.query,
          actionSummary: 'Tìm địa điểm OpenStreetMap miễn phí (0 tốn API Key)',
        });
        if (settings.assistantReadAloud) speakAndGlow(reply);
      } finally {
        setLoading(false);
      }
      return;
    }

    if (localIntent?.kind === 'shopping') {
      const reply = ensureFollowUpQuestion(
        `Dưới đây là gợi ý mua "${localIntent.productQuery}" trên Shopee, Lazada, Tiki kèm giá tham khảo cho anh Lương.`
      );
      onAddMessage({
        id: `msg-${Date.now()}-a`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        embedType: 'shopping',
        shoppingItems: localIntent.items,
      });
      if (settings.assistantReadAloud) speakAndGlow(reply, true);
      return;
    }

    if (localIntent?.kind === 'play_music') {
      const reply = `Đang phát trực tiếp bài "${localIntent.songTitle}"${localIntent.artist ? ` — ${localIntent.artist}` : ''} ngay trong app cho anh Lương.`;
      void triggerPlayMusic(localIntent.songTitle, localIntent.artist, localIntent.videoId);
      onAddMessage({
        id: `msg-${Date.now()}-a`,
        role: 'assistant',
        text: reply,
        timestamp: new Date().toISOString(),
        music: {
          title: localIntent.songTitle,
          artist: localIntent.artist,
          videoId: localIntent.videoId,
        },
        embedType: 'youtube',
        actionSummary: `Đang phát: ${localIntent.songTitle}`,
      });
      return;
    }

    // All open & semantic queries go directly to intelligent Gemini reasoning first (with smart offline fallback)!
    setLoading(true);
    try {
      const todayStr = new Date().toISOString().slice(0, 10);
      const totalRevenueToday = orders
        .filter((o) => o.createdAt.slice(0, 10) === todayStr)
        .reduce((s, o) => s + o.totalPrice, 0);
      const totalDebt = orders.reduce((s, o) => s + Math.max(0, o.remainingAmount), 0);
      const stockCount = inventory.reduce((s, i) => s + i.stock, 0);

      let latLng: { latitude: number; longitude: number } | undefined;
      if (
        navigator.geolocation &&
        (text.toLowerCase().includes('quán') || text.toLowerCase().includes('gần'))
      ) {
        try {
          const pos = await new Promise<GeolocationPosition>((resolve, reject) =>
            navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 2500 })
          );
          latLng = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
        } catch {
          // Use default Binh Tan
        }
      }

      let data: {
        ok: boolean;
        connected?: boolean;
        reply?: string;
        offlineFallback?: boolean;
        quotaExhausted?: boolean;
        exhaustedMessage?: string;
        action?: {
          type?: string;
          productQuery?: string;
          songTitle?: string;
          artist?: string;
          contactName?: string;
          phone?: string;
          messageText?: string;
          appName?: string;
          query?: string;
          places?: Array<{ title: string; uri: string }>;
        };
      } | null = null;

      if (hasConfiguredClientSlots()) {
        try {
          const unified = await executeUnifiedAssistantTurn({
            message: text,
            history: messages.slice(-6).map((m) => ({ role: m.role, text: m.text })),
            totalRevenueToday,
            totalDebt,
            stockCount,
            customers: customers.map((c) => ({ name: c.name, phone: c.phone })),
          });
          const stats = getApiKeySummaryStats();
          const totalKeys = Math.max(1, stats.enabledCount);
          const est = Math.max(1, stats.activeCount) * 48;
          setAiStatus((prev) => ({
            ...prev,
            checking: false,
            connected: true,
            ok: true,
            mode: 'online',
            quotaExhausted: false,
            activeKeyIndex: unified.slotIndex,
            totalKeys,
            estimatedRemaining: est,
            message: `Đã kết nối - Đang chạy Online (Key #${unified.slotIndex}/${totalKeys} - Còn ~${est} lượt)`,
          }));
          data = {
            ok: true,
            reply: unified.reply,
            action: unified.action,
          };
        } catch (err: unknown) {
          if (err instanceof AllApiKeysExhaustedError) {
            const stats = getApiKeySummaryStats();
            setAiStatus((prev) => ({
              ...prev,
              checking: false,
              ok: false,
              mode: 'offline',
              quotaExhausted: true,
              activeKeyIndex: 0,
              totalKeys: stats.enabledCount,
              estimatedRemaining: 0,
              message: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
            }));
            data = {
              ok: false,
              offlineFallback: true,
              quotaExhausted: true,
              exhaustedMessage: err.message,
            };
          }
        }
      }

      if (!data) {
        const connected = await isNetworkConnected();
        if (!connected) {
          setAiStatus((prev) => ({
            ...prev,
            checking: false,
            connected: false,
            ok: false,
            mode: 'offline',
            message: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
          }));
          data = {
            ok: false,
            offlineFallback: true,
            quotaExhausted: false,
            exhaustedMessage: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
          };
        } else {
          const controller = new AbortController();
          const timer = window.setTimeout(() => controller.abort(), ONLINE_AI_TIMEOUT_MS);
          try {
            const res = await fetch('/api/ai/assistant', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                message: text,
                preferredProvider: settings.preferredAiProvider || 'gemini',
                history: messages.slice(-6).map((m) => ({ role: m.role, text: m.text })),
                context: {
                  totalRevenueToday,
                  totalDebt,
                  stockCount,
                  customers: customers.map((c) => ({ name: c.name, phone: c.phone })),
                },
                latLng,
              }),
              signal: controller.signal,
            });

            const serverData = await res.json();
            if (serverData.statusInfo) {
              const isOnline = serverData.statusInfo.mode === 'online' && !serverData.offlineFallback;
              const totalKeys = Math.max(1, Number(serverData.statusInfo.totalKeys ?? 1));
              const activeKeyIndex = Math.max(1, Number(serverData.statusInfo.activeKeyIndex ?? 1));
              const estimatedRemaining = Number(serverData.statusInfo.estimatedRemaining ?? 48);
              setAiStatus((prev) => ({
                ...prev,
                checking: false,
                connected: true,
                ok: isOnline,
                mode: isOnline ? 'online' : 'offline',
                quotaExhausted: Boolean(serverData.quotaExhausted || !isOnline),
                activeKeyIndex: isOnline ? activeKeyIndex : 0,
                totalKeys: Number(serverData.statusInfo.totalKeys ?? 0),
                estimatedRemaining,
                message: isOnline
                  ? `Đã kết nối - Đang chạy Online (Key #${activeKeyIndex}/${totalKeys} - Còn ~${estimatedRemaining} lượt)`
                  : 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
              }));
            }
            data = {
              ...serverData,
              ok: Boolean(res.ok && serverData.ok && !serverData.offlineFallback),
            };
          } finally {
            window.clearTimeout(timer);
          }
        }
      }

      if (!data || !data.ok || data.offlineFallback) {
        setAiStatus((prev) => ({
          ...prev,
          checking: false,
          ok: false,
          mode: 'offline',
          quotaExhausted: Boolean(data?.quotaExhausted ?? true),
          message: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
        }));
        onReportAppError?.(data?.connected === false ? 'wifi_offline' : 'api_key_expired', data?.exhaustedMessage);
        const offlineAnswer = generateOfflineAssistantReply(text, {
          orders,
          customers,
          inventory,
        });
        const offlineShopQuery = detectSemanticShoppingOffline(text);
        const shoppingItems = offlineShopQuery
          ? buildShoppingItemsForProduct(offlineShopQuery)
          : undefined;
        const friendlyText = `${
          data?.exhaustedMessage ||
          'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng. Em vẫn hỗ trợ trả lời từ dữ liệu nội bộ bên dưới ạ.'
        }\n\n${offlineAnswer}`;
        onAddMessage({
          id: `msg-${Date.now()}-offline`,
          role: 'assistant',
          text: friendlyText,
          timestamp: new Date().toISOString(),
          shoppingItems,
          embedType: shoppingItems ? 'shopping' : undefined,
          actionSummary: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
        });
        if (settings.assistantReadAloud) speakAndGlow(offlineAnswer, true);
        return;
      }

      const action = data.action || {};
      let actionSummary = '';
      let musicObj: ChatMessage['music'];
      let shoppingItems: ChatMessage['shoppingItems'];

      if (action.type === 'play_music') {
        const title = action.songTitle || 'Anh Nhớ Em';
        const artist = action.artist || 'Tuấn Hưng';
        musicObj = { title, artist };
        void triggerPlayMusic(title, artist);
        actionSummary = `Đang phát nhạc: ${title} — ${artist}`;
      } else if (action.type === 'shopping') {
        const pq = String(action.productQuery || action.query || text).trim();
        shoppingItems = buildShoppingItemsForProduct(pq);
        actionSummary = `Gợi ý mua sắm "${pq}" trên Shopee, Lazada, Tiki`;
      } else if (action.type === 'call_contact') {
        const query = action.contactName || text;
        const matched = customers.find((c) => c.name.toLowerCase().includes(query.toLowerCase()));
        const targetPhone = action.phone || matched?.phone || '';
        const called = await nativeCallPhone(targetPhone, query);
        actionSummary = called
          ? `Đang gọi cho ${matched?.name || query}`
          : `Chưa tìm thấy số của ${query} để gọi`;
      } else if (action.type === 'send_message') {
        const query = action.contactName || '';
        const matched = customers.find((c) => c.name.toLowerCase().includes(query.toLowerCase()));
        if (matched?.phone || action.phone) {
          await nativeOpenZalo(action.phone || matched?.phone || '');
          actionSummary = `Đã mở Zalo nhắn tin tới ${matched?.name || query}`;
        }
      } else if (action.type === 'open_app' && action.appName) {
        const appRes = await nativeOpenApp(action.appName);
        actionSummary = appRes.note;
      } else if (action.type === 'read_notifications') {
        onReadNotifications();
        actionSummary = 'Đang đọc các thông báo mới nhất';
      }

      const isMapSearch =
        action.type === 'web_embed' || action.type === 'search_web';

      const searchQuery = action.query || text;
      const placeCards = isMapSearch
        ? buildPlaceCardsFromQuery(searchQuery, action.places)
        : undefined;

      if (isMapSearch) {
        const mapUrl = `https://maps.google.com/maps?q=${encodeURIComponent(searchQuery)}&t=&z=14&ie=UTF8&iwloc=&output=embed`;
        setActiveEmbed({
          type: 'maps_search',
          title: `Kết quả: ${searchQuery}`,
          embedUrl: mapUrl,
          externalUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(searchQuery)}`,
          deepLinkUrl: `geo:0,0?q=${encodeURIComponent(searchQuery)}`,
          placeCards,
          expanded: true,
        });
      }

      const rawReply = isMapSearch
        ? `OK, sau đây là kết quả cho "${searchQuery}":`
        : String(data.reply || '');
      const finalReply =
        musicObj || action.type === 'play_music' ? rawReply : ensureFollowUpQuestion(rawReply);

      const botMsg: ChatMessage = {
        id: `msg-${Date.now()}-a`,
        role: 'assistant',
        text: finalReply,
        timestamp: new Date().toISOString(),
        music: musicObj,
        places: action.places,
        placeCards,
        shoppingItems,
        embedType: isMapSearch ? 'maps_search' : shoppingItems ? 'shopping' : undefined,
        webQuery: isMapSearch ? searchQuery : undefined,
        actionSummary: actionSummary || undefined,
      };
      onAddMessage(botMsg);
      if (settings.assistantReadAloud && !musicObj) {
        speakAndGlow(botMsg.text, action.type !== 'play_music');
      }
    } catch {
      const stillConnected = await isNetworkConnected();
      setAiStatus((prev) => ({
        ...prev,
        checking: false,
        connected: stillConnected,
        ok: false,
        mode: 'offline',
        message: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
      }));
      if (!stillConnected) {
        onReportAppError?.('wifi_offline');
      }
      const offlineAnswer = generateOfflineAssistantReply(text, {
        orders,
        customers,
        inventory,
      });
      const offlineShopQuery = detectSemanticShoppingOffline(text);
      const shoppingItems = offlineShopQuery
        ? buildShoppingItemsForProduct(offlineShopQuery)
        : undefined;
      const friendlyText = !stillConnected
        ? `Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng. Em vẫn trả lời nhanh bằng dữ liệu trong máy nhé:\n\n${offlineAnswer}`
        : `Tạm thời Offline - Đã thử kết nối AI nhưng quá 15 giây hoặc máy chủ tạm bận. Sẽ tự chuyển lại Online khi ổn định:\n\n${offlineAnswer}`;
      onAddMessage({
        id: `msg-${Date.now()}-offline`,
        role: 'assistant',
        text: friendlyText,
        timestamp: new Date().toISOString(),
        shoppingItems,
        embedType: shoppingItems ? 'shopping' : undefined,
        actionSummary: 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng',
      });
      if (settings.assistantReadAloud) speakAndGlow(offlineAnswer, true);
    } finally {
      setLoading(false);
    }
  };

  const resetSilenceTimer = () => {
    if (silenceTimerRef.current) {
      window.clearTimeout(silenceTimerRef.current);
    }
    silenceTimerRef.current = window.setTimeout(() => {
      // Auto-stop after 10 seconds of silence; track misses to suggest power button / +20% sensitivity
      const missed = !receivedSpeechThisSessionRef.current;
      stopListening();
      if (missed) {
        const nextMiss = missCountRef.current + 1;
        missCountRef.current = nextMiss;
        if (nextMiss >= 3) {
          missCountRef.current = 0;
          const boosted = Math.min(60, (settings.micSensitivityBoostPercent ?? 0) + 20);
          onUpdateSettings({ micSensitivityBoostPercent: boosted });
          const hint = 'Anh bấm giữ nút nguồn 2 giây hoặc lắc máy 2 cái để gọi em nhé.';
          setWakeHintBanner(hint);
          if (settings.assistantReadAloud) onSpeakText(hint);
        }
      }
    }, 10000);
  };

  const startListeningWithAnimation = async (opts?: {
    fromWakeWord?: boolean;
    continuousFollowUp?: boolean;
  }) => {
    const SpeechRec = createUnifiedSpeechRecCtor();

    if (!SpeechRec) {
      onAddMessage({
        id: `msg-${Date.now()}-mic`,
        role: 'assistant',
        text: 'Trình duyệt chưa hỗ trợ thu âm trực tiếp, anh hãy nhập chữ bên dưới hoặc cài APK để dùng Micro chạy nền.',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    try {
      wakeRecRef.current?.stop();
    } catch {
      // Ignore
    }

    // Request mic with AEC to filter out speaker playback
    await requestAecMicrophone();

    // Audio Ducking: reduce music to 20% while listening
    if (musicPlaying) {
      applyAudioDucking(true, Boolean(opts?.fromWakeWord));
    }

    // Play start TING strictly ONCE per initial listening session (NEVER repeat on follow-up listen or restarts!)
    const isBgPassive = document.hidden && !opts?.fromWakeWord;
    if (opts?.continuousFollowUp) {
      hasPlayedStartTingRef.current = true;
    } else if (!hasPlayedStartTingRef.current && !isBgPassive) {
      hasPlayedStartTingRef.current = true;
      navigator.vibrate?.(30);
      playTingSound(
        settings.tingSoundEnabled !== false,
        settings.assistantVolume,
        'bắt đầu nghe'
      );
    }

    isActivelyListeningRef.current = true;
    receivedSpeechThisSessionRef.current = false;
    setInterimTranscript('');
    setListening(true);
    resetSilenceTimer();

    const antiSelf = settings.antiSelfAudioEnabled !== false;

    const launchRecognizer = () => {
      if (!isActivelyListeningRef.current) return;
      const rec = new SpeechRec();
      rec.lang = 'vi-VN';
      rec.continuous = false;
      rec.interimResults = true;
      recognitionRef.current = rec;

      let finalTranscript = '';

      rec.onresult = (e) => {
        let interim = '';
        let receivedValidSpeech = false;
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const chunk = e.results[i][0]?.transcript || '';

          // Protect against listening to own loudspeaker music/lyrics
          if (antiSelf && musicPlaying && isSelfAudio(chunk, nowPlaying)) {
            continue;
          }

          receivedValidSpeech = true;
          if (e.results[i].isFinal) {
            finalTranscript += chunk + ' ';
          } else {
            interim += chunk;
          }
        }

        if (receivedValidSpeech) {
          receivedSpeechThisSessionRef.current = true;
          missCountRef.current = 0;
          setWakeHintBanner(null);
          resetSilenceTimer();
        }

        const combined = (finalTranscript + interim).trim();
        if (combined) {
          setInterimTranscript(combined);
        }

        if (finalTranscript.trim()) {
          const cleaned =
            finalTranscript.replace(/^ok\s*trợ\s*lý[,.\s]*/i, '').trim() ||
            finalTranscript.trim();
          stopListening();
          handleSend(cleaned);
        }
      };

      rec.onerror = (err) => {
        if (err?.error === 'not-allowed' || err?.error === 'service-not-allowed') {
          onReportAppError?.('mic_permission');
        }
        stopListening();
      };

      rec.onend = () => {
        // Restart ONLY if still actively listening AND app is in foreground,
        // with 500ms delay and ZERO ting!
        if (isActivelyListeningRef.current && isAppForegroundRef.current && !document.hidden) {
          listenRestartTimerRef.current = window.setTimeout(() => {
            if (isActivelyListeningRef.current && isAppForegroundRef.current && !document.hidden) {
              try {
                launchRecognizer();
              } catch {
                stopListening();
              }
            }
          }, 500);
        } else {
          stopListening();
        }
      };

      rec.start();
    };

    launchRecognizer();
  };

  const stopListeningNow = () => {
    const pendingCmd = interimTranscript.replace(/^ok\s*trợ\s*lý[,.\s]*/i, '').trim();
    stopListening();
    if (pendingCmd) {
      handleSend(pendingCmd);
    }
  };

  const handleConfirmSendMessage = (
    msgId: string,
    payload: NonNullable<ChatMessage['pendingMessage']>,
    chosenChannel: 'zalo' | 'messenger' | 'sms'
  ) => {
    const encoded = encodeURIComponent(payload.text);
    const cleanPhone = (payload.phone || '').replace(/[^\d+]/g, '');

    if (chosenChannel === 'messenger') {
      openDeepLink(
        `fb-messenger://share?link=${encoded}`,
        'https://www.messenger.com/'
      );
    } else if (chosenChannel === 'sms') {
      openDeepLink(`sms:${cleanPhone}?body=${encoded}`, `sms:${cleanPhone}`);
    } else {
      const zaloWeb = cleanPhone
        ? `https://zalo.me/${cleanPhone}`
        : 'https://chat.zalo.me';
      openDeepLink(
        cleanPhone ? `zalo://conversation?phone=${cleanPhone}` : 'zalo://',
        zaloWeb
      );
    }

    setDismissedActions((p) => ({ ...p, [msgId]: true }));
    onSpeakText(`Đã mở ${chosenChannel === 'messenger' ? 'Messenger' : chosenChannel === 'sms' ? 'SMS' : 'Zalo'} cho ${payload.contactName}`);
  };

  const handleConfirmCall = (msgId: string, phone: string, contactName: string) => {
    const clean = phone.replace(/[^\d+]/g, '');
    if (!clean) return;
    openDeepLink(`tel:${clean}`, `tel:${clean}`);
    setDismissedActions((p) => ({ ...p, [msgId]: true }));
    onSpeakText(`Đang gọi cho ${contactName}`);
  };

  const quickPrompts = [
    'Tạo đơn cho anh Sơn, máy chặt, giá 5 triệu, cọc 1 triệu, giao ngày mai',
    'Hôm nay bán được bao nhiêu tiền?',
    'Đọc thông báo hôm nay',
    'Hôm nay thời tiết là sao',
    'Mở bài Anh Nhớ Em của Tuấn Hưng',
    'Gợi ý cho tôi quán nhậu ngon ở Bình Tân',
    'Nhắn tin cho anh Sơn là chiều nay có về nhà không?',
    'Gọi cho anh Sơn',
  ];

  const isBgEnabled = Boolean(settings.backgroundAssistantEverywhere || settings.wakeWordEnabled);

  return (
    <div className="space-y-3 relative">
      {/* Compact Top Bar: Small Avatar + Name + Mic + Quick Settings */}
      <div className="app-card px-4 py-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="relative w-11 h-11 rounded-2xl bubble-3d-purple flex items-center justify-center shrink-0">
              <div className="flex items-center gap-0.5 h-5">
                {[0, 1, 2, 3].map((idx) => (
                  <span
                    key={idx}
                    className={`w-1 rounded-full bg-white ${
                      listening || loading || musicPlaying || speakingGlow
                        ? 'voice-bar h-5'
                        : 'h-2'
                    }`}
                    style={{ animationDelay: `${idx * 0.14}s` }}
                  />
                ))}
              </div>
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-extrabold truncate">Trợ lý Vĩ Lương</h2>
              <p className="text-[11px] app-text-muted truncate">
                {isBgEnabled ? 'Wake Word "OK Trợ lý" đang bật' : 'Chạm Mic hoặc gõ lệnh bên dưới'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() =>
                onUpdateSettings({
                  backgroundAssistantEverywhere: !isBgEnabled,
                  wakeWordEnabled: !isBgEnabled,
                })
              }
              className={`${isBgEnabled ? 'btn-glass-3d' : 'btn-glass-secondary'} min-h-[38px] px-2.5 text-[11px] font-extrabold flex items-center gap-1.5 cursor-pointer`}
              title="Bật/tắt Trợ lý nền gọi OK Trợ lý"
            >
              <Icon3D name="sparkle" size={28} />
              <span className="hidden sm:inline">Trợ lý nền</span>
            </button>

            <button
              type="button"
              onClick={() => startListeningWithAnimation()}
              disabled={!settings.assistantEnabled}
              className="btn-glass-3d min-h-[38px] px-3 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Icon3D name="mic" size={28} />
              <span className="hidden sm:inline">Mic</span>
            </button>

            <button
              type="button"
              onClick={() => setShowQuickSettings((v) => !v)}
              className="btn-glass-secondary min-h-[38px] px-2.5 text-xs font-bold flex items-center gap-1 cursor-pointer"
              aria-label="Cài đặt nhanh trợ lý"
            >
              <Icon3D name="settings" size={28} />
            </button>
          </div>
        </div>

        {/* Voice Status & [Bật tiếng / Test giọng nói] Bar (Top of Assistant Tab) */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/35">
          <button
            type="button"
            data-voice-unlock-btn="true"
            onClick={() => {
              onUpdateSettings({ assistantEnabled: true, assistantReadAloud: true });
              setSpeakingGlow(true);
              unlockAudioForSpeech({
                speakTestPhrase: true,
                volume: 100,
                persona: settings.voicePersona,
              });
              window.setTimeout(() => setSpeakingGlow(false), 3200);
            }}
            className="text-left text-xs font-extrabold flex items-center gap-2 cursor-pointer"
          >
            <span
              className={`inline-block w-2.5 h-2.5 rounded-full shrink-0 ${
                voiceRuntime.audioUnlocked &&
                settings.assistantEnabled &&
                settings.assistantReadAloud !== false
                  ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.85)]'
                  : 'bg-amber-500 animate-pulse'
              }`}
            />
            <span>
              {voiceRuntime.audioUnlocked &&
              settings.assistantEnabled &&
              settings.assistantReadAloud !== false
                ? 'Giọng nói: Đang bật'
                : 'Giọng nói: Đang tắt - Bấm để bật'}
            </span>
          </button>

          <button
            type="button"
            data-voice-unlock-btn="true"
            onClick={() => {
              onUpdateSettings({ assistantEnabled: true, assistantReadAloud: true });
              setSpeakingGlow(true);
              unlockAudioForSpeech({
                speakTestPhrase: true,
                volume: 100,
                persona: settings.voicePersona,
              });
              window.setTimeout(() => setSpeakingGlow(false), 3200);
            }}
            className="btn-glass-3d min-h-[36px] px-3 text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
          >
            <Icon3D name="speaker" size={28} />
            <span>
              {voiceRuntime.audioUnlocked &&
              settings.assistantEnabled &&
              settings.assistantReadAloud !== false
                ? 'Test giọng nói'
                : 'Bật tiếng / Test giọng nói'}
            </span>
          </button>
        </div>

        {/* Online / Offline Status Strip + Reconnect Online Button */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-white/35 text-[11px]">
          <span className="font-bold flex items-center gap-1.5">
            <span
              className={`inline-block w-2 h-2 rounded-full ${
                aiStatus.checking
                  ? 'bg-sky-500 animate-pulse'
                  : aiStatus.mode === 'online' && aiStatus.ok && !aiStatus.quotaExhausted
                    ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.85)]'
                    : 'bg-amber-500'
              }`}
            />
            <span>
              {aiStatus.checking
                ? 'API Key: Đang kiểm tra kết nối Online...'
                : aiStatus.mode === 'online' && aiStatus.ok && !aiStatus.quotaExhausted
                  ? `API Key: Đã kết nối - Đang chạy Online (Key #${Math.max(1, aiStatus.activeKeyIndex)}/${Math.max(1, aiStatus.totalKeys)} - Còn ~${Math.max(1, aiStatus.estimatedRemaining)} lượt)`
                  : 'Tạm thời Offline - Sẽ tự chuyển lại Online khi có mạng'}
            </span>
          </span>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="px-2 py-0.5 rounded-lg bg-white/50 dark:bg-slate-800/60 text-[10px] font-extrabold">
              {settings.onlinePriorityMode === 'auto' ? 'Tự động' : 'Ưu tiên Online'}
            </span>
            <button
              type="button"
              disabled={aiStatus.checking}
              onClick={async () => {
                const res = await probeOnlineAiConnectivity({
                  forceLiveTest: true,
                  resetCooldown: true,
                });
                onSpeakText(
                  res.ok
                    ? 'Đã kết nối lại AI Online thành công.'
                    : res.message || 'Hiện đang tạm thời Offline.'
                );
              }}
              className="btn-glass-3d px-2.5 py-1 text-[10px] font-extrabold cursor-pointer disabled:opacity-60"
            >
              {aiStatus.checking ? 'Đang thử...' : 'Thử kết nối lại Online'}
            </button>
            {(aiStatus.mode === 'offline' || aiStatus.quotaExhausted) && (
              <button
                type="button"
                onClick={() =>
                  onOpenSettingsApiKeyGuide
                    ? onOpenSettingsApiKeyGuide()
                    : onNavigateTab('settings')
                }
                className="btn-glass-secondary px-2.5 py-1 text-[10px] font-extrabold text-violet-700 dark:text-violet-200 cursor-pointer"
              >
                Đổi API Key
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Wake Word Miss / Sensitivity Adjustment Hint Bubble */}
      {wakeHintBanner && (
        <div className="app-card p-3 bg-violet-500/20 border border-violet-300/80 flex flex-wrap items-center justify-between gap-2 shadow-md">
          <p className="text-xs font-extrabold">{wakeHintBanner}</p>
          <button
            type="button"
            onClick={() => setWakeHintBanner(null)}
            className="btn-glass-secondary px-2.5 py-1 text-[11px] font-bold cursor-pointer"
          >
            Đã hiểu
          </button>
        </div>
      )}

      {/* Autoplay-blocked Speech Unlock Bubble inside Assistant Tab */}
      {voiceRuntime.speechBlocked && (
        <div className="app-card p-3.5 bg-amber-400/25 border-2 border-amber-300/90 flex flex-wrap items-center justify-between gap-2.5 shadow-lg">
          <div className="flex items-center gap-2 min-w-0">
            <Icon3D name="speaker" size={28} />
            <p className="text-xs font-extrabold">
              Anh bấm vào màn hình 1 cái để em nói được nhé
            </p>
          </div>
          <button
            type="button"
            data-voice-unlock-btn="true"
            onClick={() => {
              onUpdateSettings({ assistantEnabled: true, assistantReadAloud: true });
              setSpeakingGlow(true);
              unlockAudioForSpeech({
                speakPending: Boolean(voiceRuntime.pendingBlockedText),
                speakTestPhrase: !voiceRuntime.pendingBlockedText,
                volume: 100,
                persona: settings.voicePersona,
              });
              window.setTimeout(() => setSpeakingGlow(false), 3200);
            }}
            className="btn-glass-3d min-h-[36px] px-3 text-xs font-extrabold cursor-pointer shrink-0"
          >
            Bấm để bật tiếng
          </button>
        </div>
      )}

      {/* Collapsible Quick Settings Drawer */}
      {showQuickSettings && (
        <div className="app-card p-3.5 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold">Trợ lý</span>
            <LiquidToggle
              checked={settings.assistantEnabled}
              onChange={() =>
                onUpdateSettings({ assistantEnabled: !settings.assistantEnabled })
              }
              ariaLabel="Bật tắt trợ lý"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold">Đọc tiếng</span>
            <LiquidToggle
              checked={settings.assistantReadAloud}
              onChange={() =>
                onUpdateSettings({ assistantReadAloud: !settings.assistantReadAloud })
              }
              ariaLabel="Đọc thành tiếng"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold">Trợ lý nền</span>
            <LiquidToggle
              checked={isBgEnabled}
              onChange={() =>
                onUpdateSettings({
                  backgroundAssistantEverywhere: !isBgEnabled,
                  wakeWordEnabled: !isBgEnabled,
                })
              }
              ariaLabel="Trợ lý nền"
            />
          </div>
          <button
            type="button"
            onClick={onClearChat}
            className="btn-glass-secondary min-h-[36px] px-3 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Icon3D name="trash" size={28} />
            <span>Xóa chat</span>
          </button>
        </div>
      )}

      {/* 3D Animated Listening Center Stage (Part 3) */}
      {listening && (
        <div className="app-card p-6 text-center space-y-4 overflow-hidden relative">
          {/* Orbiting Floating Music Notes & Light Particles */}
          <div className="relative mx-auto w-44 h-44 flex items-center justify-center">
            <span
              className="absolute inset-0 rounded-full border-2 border-purple-400/50 animate-ping"
              style={{ animationDuration: '1.6s' }}
            />
            <span
              className="absolute inset-4 rounded-full border-2 border-sky-400/60 animate-ping"
              style={{ animationDuration: '1.2s' }}
            />
            <span className="absolute -top-1 left-6 text-xl animate-bounce">🎵</span>
            <span
              className="absolute top-6 -right-1 text-lg animate-bounce"
              style={{ animationDelay: '0.3s' }}
            >
              🎵
            </span>
            <span
              className="absolute bottom-2 left-4 text-base animate-pulse"
              style={{ animationDelay: '0.2s' }}
            >
              ✨
            </span>
            <span
              className="absolute -bottom-1 right-7 text-xl animate-bounce"
              style={{ animationDelay: '0.5s' }}
            >
              🎵
            </span>

            <button
              type="button"
              onClick={stopListeningNow}
              className="relative z-10 w-28 h-28 rounded-full bubble-3d-purple flex flex-col items-center justify-center gap-1.5 cursor-pointer shadow-2xl"
            >
              <div className="flex items-center gap-1 h-7">
                {[0, 1, 2, 3, 4].map((bar) => (
                  <span
                    key={bar}
                    className="w-1.5 rounded-full bg-white voice-bar h-7"
                    style={{ animationDelay: `${bar * 0.1}s` }}
                  />
                ))}
              </div>
              <span className="text-[11px] font-extrabold text-white">Chạm để xong</span>
            </button>
          </div>

          <div className="space-y-1.5">
            <p className="text-xs font-extrabold uppercase tracking-wider text-purple-700 dark:text-purple-300">
              Đang nghe lệnh tiếng Việt...
            </p>
            <div className="app-card-muted px-4 py-3 min-h-[50px] flex items-center justify-center">
              <p className="text-base font-extrabold">
                {interimTranscript || 'Hãy nói: "Nhắn tin cho anh Sơn...", "Mở bài Anh Nhớ Em...", "Gợi ý quán ngon Bình Tân"...'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Active Embedded Viewer (Maps Search / Directions / YouTube — expands up to 80% screen!) */}
      {activeEmbed && (
        <div
          className={`app-card overflow-hidden flex flex-col transition-all duration-300 ${
            activeEmbed.expanded ? 'min-h-[68vh] max-h-[80vh]' : 'min-h-[260px]'
          }`}
        >
          <div className="px-4 py-2.5 border-b border-white/40 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <Icon3D
                name={activeEmbed.type === 'youtube' ? 'music' : 'address'}
                size={28}
              />
              <span className="text-xs sm:text-sm font-extrabold truncate">
                {activeEmbed.title}
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() =>
                  openDeepLink(
                    activeEmbed.deepLinkUrl || activeEmbed.externalUrl,
                    activeEmbed.externalUrl
                  )
                }
                className="btn-glass-3d min-h-[32px] px-2.5 text-[11px] font-bold cursor-pointer"
              >
                {activeEmbed.type === 'youtube'
                  ? 'Mở bằng app YouTube'
                  : 'Mở app Google Maps'}
              </button>
              <button
                type="button"
                onClick={() =>
                  setActiveEmbed((prev) =>
                    prev ? { ...prev, expanded: !prev.expanded } : null
                  )
                }
                className="btn-glass-secondary min-h-[32px] px-2.5 text-[11px] font-bold cursor-pointer"
              >
                {activeEmbed.expanded ? 'Thu gọn' : 'Phóng to'}
              </button>
              <button
                type="button"
                onClick={() => setActiveEmbed(null)}
                className="btn-glass-secondary min-h-[32px] px-2.5 text-[11px] font-bold cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>

          {/* Embedded Player (Real YouTube IFrame Player API or Maps Iframe) */}
          <div className={activeEmbed.expanded ? 'flex-1 flex flex-col min-h-0 overflow-y-auto' : ''}>
            {activeEmbed.type === 'youtube' && activeEmbed.videoId ? (
              <div
                ref={ytPlayerHostRef}
                className={`w-full bg-black ${
                  activeEmbed.expanded ? 'h-80 sm:h-[420px]' : 'h-48'
                }`}
              />
            ) : (
              <iframe
                title={activeEmbed.title}
                src={activeEmbed.embedUrl}
                allow="autoplay; encrypted-media; geolocation; picture-in-picture"
                allowFullScreen
                className={`w-full border-0 bg-white ${
                  activeEmbed.type === 'youtube'
                    ? activeEmbed.expanded
                      ? 'h-80 sm:h-[420px]'
                      : 'h-48'
                    : activeEmbed.placeCards
                      ? 'h-56 sm:h-64 shrink-0'
                      : activeEmbed.expanded
                        ? 'h-[58vh]'
                        : 'h-56'
                }`}
              />
            )}

            {/* Rich Restaurant / Place List Under Map Embed */}
            {activeEmbed.placeCards && activeEmbed.placeCards.length > 0 && (
              <div className="p-3 space-y-2.5 overflow-y-auto">
                {activeEmbed.placeCards.map((place, idx) => (
                  <div
                    key={idx}
                    className="app-card-muted p-3 flex flex-col sm:flex-row gap-3"
                  >
                    <img
                      src={place.image}
                      alt={place.name}
                      className="w-full sm:w-24 h-28 sm:h-24 rounded-2xl object-cover shrink-0 border border-white/70"
                    />
                    <div className="flex-1 min-w-0 space-y-1">
                      <p className="text-sm font-extrabold truncate">{place.name}</p>
                      <p className="text-xs font-bold text-amber-600 dark:text-amber-300">
                        ★ {place.rating} · {place.reviews}
                      </p>
                      <p className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                        {place.status}
                      </p>
                      <p className="text-xs app-text-muted truncate">{place.address}</p>

                      <div className="flex flex-wrap gap-1.5 pt-1.5">
                        <a
                          href={`https://www.google.com/search?q=${encodeURIComponent(`menu ${place.name}`)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn-glass-secondary min-h-[30px] px-2.5 text-[11px] font-bold"
                        >
                          Menu
                        </a>
                        {place.phone && (
                          <button
                            type="button"
                            onClick={() => openDeepLink(`tel:${place.phone}`, `tel:${place.phone}`)}
                            className="btn-glass-secondary min-h-[30px] px-2.5 text-[11px] font-bold cursor-pointer"
                          >
                            Gọi
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            const dirUrl = `https://maps.google.com/maps?saddr=Current+Location&daddr=${encodeURIComponent(place.directionsQuery)}&output=embed`;
                            setActiveEmbed({
                              type: 'maps_directions',
                              title: `Chỉ đường tới ${place.name}`,
                              embedUrl: dirUrl,
                              externalUrl: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(place.directionsQuery)}`,
                              deepLinkUrl: `comgooglemaps://?daddr=${encodeURIComponent(place.directionsQuery)}`,
                              expanded: true,
                            });
                          }}
                          className="btn-glass-3d min-h-[30px] px-2.5 text-[11px] font-bold cursor-pointer"
                        >
                          Đường đi
                        </button>
                        {place.website && (
                          <a
                            href={place.website}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn-glass-secondary min-h-[30px] px-2.5 text-[11px] font-bold"
                          >
                            Trang web
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (navigator.share) {
                              navigator.share({
                                title: place.name,
                                text: `${place.name} - ${place.address}`,
                                url: place.website || activeEmbed.externalUrl,
                              }).catch(() => {});
                            } else {
                              openDeepLink(
                                'zalo://',
                                `https://zalo.me/`
                              );
                            }
                          }}
                          className="btn-glass-secondary min-h-[30px] px-2.5 text-[11px] font-bold cursor-pointer"
                        >
                          Chia sẻ
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Compact Chat Area + Center Quick Mic */}
      <div className="app-card p-3.5 sm:p-4 space-y-3">
        {/* Quick Prompts Strip */}
        <div className="flex gap-1.5 overflow-x-auto pb-1">
          {quickPrompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => handleSend(prompt)}
              className="btn-glass-secondary min-h-[34px] px-3 py-1 text-[11px] font-bold whitespace-nowrap shrink-0 cursor-pointer"
            >
              {prompt}
            </button>
          ))}
        </div>

        {/* Messages Feed */}
        <div
          className={`space-y-3 overflow-y-auto pr-1 ${
            activeEmbed ? 'max-h-[240px]' : 'max-h-[360px]'
          }`}
        >
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
            >
              <div
                className={`max-w-[90%] md:max-w-[78%] rounded-[20px] p-3 sm:p-3.5 text-xs sm:text-sm space-y-2.5 ${
                  msg.role === 'user' ? 'btn-glass-3d' : 'app-card-muted'
                }`}
              >
                <p className="leading-relaxed whitespace-pre-line">{msg.text}</p>

                {msg.actionSummary && (
                  <p className="text-xs font-bold opacity-90 flex items-center gap-2 pt-1.5 border-t border-white/30">
                    <Icon3D name="phone" size={28} />
                    <span>{msg.actionSummary}</span>
                  </p>
                )}

                {/* Pending Send Message Confirmation Bubble */}
                {msg.pendingMessage && !dismissedActions[msg.id] && (
                  <div className="p-3 rounded-2xl bg-white/55 border border-white/80 text-slate-900 space-y-2.5">
                    <p className="text-xs font-extrabold">
                      Nhắn cho {msg.pendingMessage.contactName}: &ldquo;{msg.pendingMessage.text}&rdquo;
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          handleConfirmSendMessage(msg.id, msg.pendingMessage!, 'zalo')
                        }
                        className="btn-glass-3d min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Gửi Zalo
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleConfirmSendMessage(msg.id, msg.pendingMessage!, 'messenger')
                        }
                        className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Messenger
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleConfirmSendMessage(msg.id, msg.pendingMessage!, 'sms')
                        }
                        className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        SMS
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setDismissedActions((p) => ({ ...p, [msg.id]: true }))
                        }
                        className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Hủy
                      </button>
                    </div>
                  </div>
                )}

                {/* Pending Call Confirmation Bubble */}
                {msg.pendingCall && !dismissedActions[msg.id] && (
                  <div className="p-3 rounded-2xl bg-white/55 border border-white/80 text-slate-900 space-y-2">
                    <p className="text-xs font-extrabold">
                      Gọi cho {msg.pendingCall.contactName} — {msg.pendingCall.phone || 'Chưa có số'}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {msg.pendingCall.phone && (
                        <button
                          type="button"
                          onClick={() =>
                            handleConfirmCall(
                              msg.id,
                              msg.pendingCall!.phone,
                              msg.pendingCall!.contactName
                            )
                          }
                          className="btn-glass-3d min-h-[34px] px-4 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                        >
                          <Icon3D name="phone" size={28} />
                          <span>Gọi ngay</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setDismissedActions((p) => ({ ...p, [msg.id]: true }))
                        }
                        className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Hủy
                      </button>
                    </div>
                  </div>
                )}

                {/* Shopping Cards (Shopee / Lazada / Tiki / TikTok Shop Deep Links) */}
                {msg.shoppingItems && msg.shoppingItems.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                    {msg.shoppingItems.map((item, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => openDeepLink(item.deepLink, item.fallbackWeb)}
                        className="p-2.5 rounded-2xl bg-white/65 border border-white text-left text-slate-900 flex items-center gap-2.5 cursor-pointer hover:scale-[1.01] transition-transform"
                      >
                        <img
                          src={item.image}
                          alt={item.title}
                          className="w-12 h-12 rounded-xl object-cover shrink-0 border border-white"
                        />
                        <div className="min-w-0 flex-1">
                          <span
                            className="inline-block px-2 py-0.5 rounded-md text-[10px] font-extrabold text-white"
                            style={{ backgroundColor: item.badgeColor }}
                          >
                            {item.store}
                          </span>
                          <p className="text-xs font-extrabold truncate mt-0.5">
                            {item.title}
                          </p>
                          <p className="text-[11px] font-bold text-rose-600">{item.price}</p>
                        </div>
                      </button>
                    ))}
                  </div>
                )}

                {/* Pending Voice Order Draft Card (Part 1) */}
                {msg.pendingOrderDraft && !dismissedActions[msg.id] && (
                  <div className="p-3 rounded-2xl bg-white/60 border border-white/85 text-slate-900 space-y-2.5">
                    <div className="text-xs space-y-1">
                      <p className="font-extrabold text-purple-800">
                        Đơn nháp bằng giọng nói:
                      </p>
                      <p>
                        • Khách: <strong>{msg.pendingOrderDraft.customerName || 'Chưa rõ'}</strong>
                        {msg.pendingOrderDraft.phone ? ` (${msg.pendingOrderDraft.phone})` : ''}
                      </p>
                      <p>
                        • Máy: <strong>{msg.pendingOrderDraft.productName || 'Chưa rõ'}</strong>
                      </p>
                      <p>
                        • Giá:{' '}
                        <strong>
                          {msg.pendingOrderDraft.totalPrice > 0
                            ? formatVND(msg.pendingOrderDraft.totalPrice)
                            : 'Chưa có giá'}
                        </strong>{' '}
                        ·{' '}
                        {msg.pendingOrderDraft.depositAmount > 0
                          ? `Cọc: ${formatVND(msg.pendingOrderDraft.depositAmount)} (${
                              msg.pendingOrderDraft.depositMethod === 'transfer'
                                ? 'Chuyển khoản'
                                : 'Tiền mặt'
                            })`
                          : 'Không cọc'}
                      </p>
                      <p>• Giao: {msg.pendingOrderDraft.deliveryDate}</p>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {msg.pendingOrderDraft.missingFields.includes('depositAmount') &&
                        msg.pendingOrderDraft.depositAmount <= 0 &&
                        !msg.pendingOrderDraft.depositExplicitNone &&
                        learnedHabits?.commonDeposit && (
                          <button
                            type="button"
                            onClick={() => {
                              const applied: VoiceOrderDraft = {
                                ...msg.pendingOrderDraft!,
                                depositAmount: learnedHabits.commonDeposit!.amount,
                                missingFields: msg.pendingOrderDraft!.missingFields.filter(
                                  (f) => f !== 'depositAmount'
                                ),
                              };
                              setDismissedActions((p) => ({ ...p, [msg.id]: true }));
                              pushVoiceDraftPrompt(applied);
                            }}
                            className="btn-glass-3d min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                          >
                            Cọc {formatVND(learnedHabits.commonDeposit.amount)} như mọi lần
                          </button>
                        )}
                      {msg.pendingOrderDraft.totalPrice > 0 && msg.pendingOrderDraft.productName && (
                        <button
                          type="button"
                          onClick={() =>
                            commitVoiceOrderDraft(msg.pendingOrderDraft!, msg.id)
                          }
                          className="btn-glass-3d min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                        >
                          Đúng - Lưu đơn
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setActiveOrderDraft(msg.pendingOrderDraft!);
                          setDraftEditHint(true);
                          onSpeakText(
                            'Anh muốn sửa phần nào? Nói ví dụ: sửa giá thành 4 triệu nhé.'
                          );
                          startListeningWithAnimation();
                        }}
                        className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Sửa lại
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDismissedActions((p) => ({ ...p, [msg.id]: true }));
                          setActiveOrderDraft(null);
                          setDraftEditHint(false);
                        }}
                        className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Hủy
                      </button>
                    </div>
                  </div>
                )}

                {/* Saved Order Actions (Part 1 post-save quick print/JPG) */}
                {msg.savedOrderSummary && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        const found = orders.find((o) => o.id === msg.savedOrderSummary!.orderId);
                        if (found) onOpenOrderInvoice(found, { openBluetooth: true });
                      }}
                      className="btn-glass-3d min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                    >
                      In phiếu
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const found = orders.find((o) => o.id === msg.savedOrderSummary!.orderId);
                        if (found) onOpenOrderInvoice(found, { autoSaveJpg: true });
                      }}
                      className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                    >
                      Lưu JPG
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const found = orders.find((o) => o.id === msg.savedOrderSummary!.orderId);
                        if (found) onOpenOrderInvoice(found);
                      }}
                      className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                    >
                      Xem đơn
                    </button>
                  </div>
                )}

                {/* Part 4: Today's Notifications Summary List */}
                {msg.todayNotificationsSummary && (
                  <div className="p-3 rounded-2xl bg-white/55 border border-white/80 text-slate-900 space-y-2.5">
                    <div className="space-y-1.5 max-h-52 overflow-y-auto">
                      {msg.todayNotificationsSummary.items.map((n, idx) => (
                        <div
                          key={n.id}
                          className="p-2 rounded-xl bg-white/65 border border-white text-xs flex items-start justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <p className="font-extrabold">
                              {idx + 1}. {n.appName} ·{' '}
                              {new Date(n.timestamp).toLocaleTimeString('vi-VN', {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </p>
                            <p className="font-bold text-slate-800">{n.sender}</p>
                            <p className="text-slate-700">{n.message}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => onReadSingleNotification(n)}
                            className="btn-glass-secondary min-h-[30px] px-2 text-[11px] font-bold shrink-0 cursor-pointer"
                          >
                            Đọc
                          </button>
                        </div>
                      ))}
                    </div>
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => handleSend('Đọc thông báo hôm nay')}
                        className="btn-glass-3d min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Đọc lại
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onClearTodayNotifications();
                          onSpeakText('Đã xóa lịch sử thông báo hôm nay');
                        }}
                        className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Xóa lịch sử hôm nay
                      </button>
                    </div>
                  </div>
                )}

                {/* Part 6: Matching Orders Cards */}
                {msg.matchingOrders && msg.matchingOrders.length > 0 && (
                  <div className="space-y-2 pt-1">
                    {msg.matchingOrders.map((ord) => (
                      <div
                        key={ord.id}
                        className="p-2.5 rounded-2xl bg-white/60 border border-white text-slate-900 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0 text-xs">
                          <p className="font-extrabold">
                            #{ord.orderCode} — {ord.customerName}
                          </p>
                          <p className="truncate">
                            {ord.productName} · {formatVND(ord.totalPrice)} (Còn:{' '}
                            {formatVND(ord.remainingAmount)})
                          </p>
                        </div>
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => onOpenOrderInvoice(ord)}
                            className="btn-glass-3d min-h-[30px] px-2.5 text-[11px] font-bold cursor-pointer"
                          >
                            Xem / In
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenOrderInvoice(ord, { autoSaveJpg: true })}
                            className="btn-glass-secondary min-h-[30px] px-2.5 text-[11px] font-bold cursor-pointer"
                          >
                            Lưu JPG
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Part 6: Explicit Delete Order Confirmation */}
                {msg.pendingDeleteOrder && !dismissedActions[msg.id] && (
                  <div className="p-3 rounded-2xl bg-red-500/15 border border-red-300/70 space-y-2">
                    <p className="text-xs font-extrabold">
                      Xác nhận xóa đơn #{msg.pendingDeleteOrder.orderCode} (
                      {msg.pendingDeleteOrder.customerName} — {msg.pendingDeleteOrder.productName})?
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          onDeleteOrder(msg.pendingDeleteOrder!.orderId);
                          setDismissedActions((p) => ({ ...p, [msg.id]: true }));
                        }}
                        className="btn-glass-3d min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Xác nhận xóa
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setDismissedActions((p) => ({ ...p, [msg.id]: true }))
                        }
                        className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                      >
                        Hủy
                      </button>
                    </div>
                  </div>
                )}

                {/* Map Search Re-open Button if message had webQuery */}
                {msg.webQuery && !activeEmbed && (
                  <button
                    type="button"
                    onClick={() =>
                      setActiveEmbed({
                        type: 'maps_search',
                        title: `Kết quả: ${msg.webQuery}`,
                        embedUrl: `https://maps.google.com/maps?q=${encodeURIComponent(msg.webQuery!)}&t=&z=14&ie=UTF8&iwloc=&output=embed`,
                        externalUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(msg.webQuery!)}`,
                        placeCards: msg.placeCards,
                        expanded: true,
                      })
                    }
                    className="btn-glass-3d min-h-[34px] px-3 text-xs font-bold cursor-pointer"
                  >
                    Mở lại bản đồ & danh sách quán
                  </button>
                )}
              </div>
            </div>
          ))}

          {loading && (
            <div className="flex justify-start">
              <div className="app-card-muted px-4 py-2.5 text-xs font-bold flex items-center gap-2">
                <Icon3D name="assistant" size={28} className="animate-pulse" />
                <span>Trợ lý Vĩ Lương đang xử lý...</span>
              </div>
            </div>
          )}
          <div ref={chatEndRef} />
        </div>

        {/* Center Big 3D Mic Trigger */}
        {!listening && (
          <div className="flex justify-center py-1">
            <button
              type="button"
              onClick={() => startListeningWithAnimation()}
              disabled={!settings.assistantEnabled}
              className="w-16 h-16 rounded-full bubble-3d-purple flex flex-col items-center justify-center text-white shadow-xl hover:scale-105 active:scale-95 transition-transform cursor-pointer disabled:opacity-45"
              title='Bấm để nói hoặc gọi "OK Trợ lý"'
            >
              <Icon3D name="mic" size={36} />
            </button>
          </div>
        )}

        {/* Compact Bottom Input Bar */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleSend();
          }}
          className="flex items-center gap-2 pt-2 border-t border-white/40"
        >
          <button
            type="button"
            onClick={() => (listening ? stopListeningNow() : startListeningWithAnimation())}
            disabled={!settings.assistantEnabled}
            className="btn-glass-secondary min-h-[44px] min-w-[44px] px-3 flex items-center justify-center shrink-0 cursor-pointer"
            aria-label="Nói với trợ lý"
          >
            <Icon3D name="mic" size={28} />
          </button>

          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={!settings.assistantEnabled}
            placeholder={
              settings.assistantEnabled
                ? 'Nói "OK Trợ lý..." hoặc nhập lệnh...'
                : 'Trợ lý đang tắt'
            }
            className="flex-1 min-h-[44px] px-3.5 text-sm app-input"
          />

          <button
            type="submit"
            disabled={!settings.assistantEnabled || !input.trim() || loading}
            className="btn-glass-3d min-h-[44px] px-4 text-xs font-bold shrink-0 cursor-pointer disabled:opacity-50"
          >
            Gửi
          </button>
        </form>
      </div>

      {/* Mini Music Player Bar (Pinned cleanly inside Tab Assistant when music active) */}
      {nowPlaying && (
        <div className="app-card p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <Icon3D name="music" size={36} />
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-extrabold truncate">
                  {nowPlaying.title} — {nowPlaying.artist}
                </p>
                <p className="text-[11px] font-mono tabular-nums app-text-muted">
                  {Math.floor(musicSec / 60)}:{String(musicSec % 60).padStart(2, '0')} / 4:00
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={togglePlayPauseMusic}
                className="btn-glass-3d min-h-[34px] px-3 text-xs font-bold cursor-pointer"
              >
                {musicPlaying ? 'Tạm dừng' : 'Phát'}
              </button>
              <button
                type="button"
                onClick={handleNextSong}
                className="btn-glass-secondary min-h-[34px] px-3 text-xs font-bold cursor-pointer"
              >
                Bài tiếp
              </button>
              <button
                type="button"
                onClick={() =>
                  openDeepLink(
                    nowPlaying.videoId
                      ? `vnd.youtube://watch?v=${nowPlaying.videoId}`
                      : `vnd.youtube://results?search_query=${encodeURIComponent(`${nowPlaying.title} ${nowPlaying.artist}`)}`,
                    nowPlaying.videoId
                      ? `https://www.youtube.com/watch?v=${nowPlaying.videoId}`
                      : `https://www.youtube.com/results?search_query=${encodeURIComponent(`${nowPlaying.title} ${nowPlaying.artist}`)}`
                  )
                }
                className="btn-glass-secondary min-h-[34px] px-2.5 text-[11px] font-bold cursor-pointer"
              >
                Mở bằng app YouTube
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
            <input
              type="range"
              min={0}
              max={240}
              value={musicSec}
              onChange={(e) => {
                const s = Number(e.target.value);
                setMusicSec(s);
                sendYouTubeCommand('seekTo', [s, true]);
              }}
              className="liquid-slider"
              aria-label="Thanh tua nhạc"
            />
            <div className="flex items-center gap-2">
              <Icon3D name="volume" size={28} />
              <input
                type="range"
                min={0}
                max={100}
                value={musicVolume}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setMusicVolume(v);
                  onUpdateSettings({ mediaVolume: v });
                  sendYouTubeCommand('setVolume', [v]);
                }}
                className="liquid-slider"
                aria-label="Âm lượng nhạc"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
