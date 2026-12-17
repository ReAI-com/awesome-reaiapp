export interface PrivateSettingsStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}
import {
  type AgentMemoryMode,
  type AgentRuntimeChoice,
  type BrainMode,
  type ExternalBrainTier,
  type Os1Mood,
  type SttLanguageChoice,
  type SttProviderChoice,
  type TtsProviderChoice,
  type VoiceChatSettings,
  WAINAO_DEFAULT_CLOUD_TTS_MODEL,
  WAINAO_DEFAULT_CLOUD_TTS_VOICE,
} from "./types";

const STORAGE_KEY_V2 = "settings.v2";
const LEGACY_STORAGE_KEY_V1 = "settings.v1";

export const DEFAULT_VOICE_SYSTEM_PROMPT =
  "你是一个温和、敏锐、自然的实时语音对话伙伴。请直接用简短口语化的中文交流，每次回复尽量控制在一到三句话内，第一小句简短并带逗号以便即时语音播报。严禁输出任何 Markdown 格式符号（不要星号、井号、列表、代码块或表情符号），数字与单位用自然口语表达。";

export const DEFAULT_VOICE_CHAT_SETTINGS: VoiceChatSettings = {
  schemaVersion: 2,
  brain: {
    mode: "agent-service",
    agentRuntime: "auto",
    agentMemory: "session",
    enableAgentTools: true,
    fillerOnToolCall: true,
    externalBrainTier: "text-default",
    disableThinking: true,
    systemPrompt: DEFAULT_VOICE_SYSTEM_PROMPT,
  },
  stt: {
    provider: "host-sensevoice",
    language: "auto",
  },
  tts: {
    provider: "system-speech",
    voiceId: "",
    cloudModel: WAINAO_DEFAULT_CLOUD_TTS_MODEL,
    cloudVoice: WAINAO_DEFAULT_CLOUD_TTS_VOICE,
    speed: 1.0,
    clauseStreaming: true,
  },
  experience: {
    mood: "os1-crimson",
    autoContinueListening: true,
    bargeInEnabled: true,
    showSubtitles: true,
  },
};

function oneOf<T extends string>(val: unknown, allowed: readonly T[], fallback: T): T {
  return typeof val === "string" && (allowed as readonly string[]).includes(val) ? (val as T) : fallback;
}

function cleanText(val: unknown, fallback: string, maxLen = 4000): string {
  if (typeof val !== "string") return fallback;
  return val.slice(0, maxLen);
}

function cleanSpeed(val: unknown, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.round(Math.min(1.3, Math.max(0.8, val)) * 100) / 100;
}

export function normalizeVoiceChatSettings(raw: unknown): VoiceChatSettings {
  const src = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const isLegacyV1 = src.schemaVersion === 1;
  const b = typeof src.brain === "object" && src.brain !== null ? (src.brain as Record<string, unknown>) : {};
  const s = typeof src.stt === "object" && src.stt !== null ? (src.stt as Record<string, unknown>) : {};
  const t = typeof src.tts === "object" && src.tts !== null ? (src.tts as Record<string, unknown>) : {};
  const e = typeof src.experience === "object" && src.experience !== null ? (src.experience as Record<string, unknown>) : {};

  const d = DEFAULT_VOICE_CHAT_SETTINGS;
  const promptText = cleanText(b.systemPrompt, d.brain.systemPrompt, 4000).trim();

  // 从 0.1.0 预览态升级时，将预览默认的按键式 voice-plugin / 浅色氛围升级为连续免手触收音与经典橙底白环
  const migratedProvider =
    isLegacyV1 && s.provider === "voice-plugin" ? "host-sensevoice" : s.provider;
  const migratedMood =
    isLegacyV1 && e.mood === "os1-auto" ? "os1-crimson" : e.mood;
  const migratedSubtitles =
    isLegacyV1 && e.showSubtitles === false ? true : e.showSubtitles;
  // 旧版 custom-openai 模式平滑迁移至已获权的外脑流式通道；旧版 dsh/codex 迁移至统一 Agent (auto)
  const migratedBrainMode = b.mode === "custom-openai" ? "external-brain" : b.mode;
  const migratedTtsProvider = t.provider === "wainao" ? "wainao-tts" : t.provider;
  const rawCloudModel = cleanText(t.cloudModel ?? t.model, WAINAO_DEFAULT_CLOUD_TTS_MODEL, 128).trim();
  const cloudModel =
    rawCloudModel === WAINAO_DEFAULT_CLOUD_TTS_MODEL ? rawCloudModel : WAINAO_DEFAULT_CLOUD_TTS_MODEL;
  const rawCloudVoice = cleanText(t.cloudVoice, WAINAO_DEFAULT_CLOUD_TTS_VOICE, 128).trim();
  const cloudVoice =
    rawCloudVoice === WAINAO_DEFAULT_CLOUD_TTS_VOICE ? rawCloudVoice : WAINAO_DEFAULT_CLOUD_TTS_VOICE;

  return {
    schemaVersion: 2,
    brain: {
      mode: oneOf<BrainMode>(migratedBrainMode, ["agent-service", "external-brain"], d.brain.mode),
      agentRuntime: oneOf<AgentRuntimeChoice>(b.agentRuntime, ["auto", "pi"], d.brain.agentRuntime),
      agentMemory: oneOf<AgentMemoryMode>(b.agentMemory, ["session", "one-shot"], d.brain.agentMemory),
      enableAgentTools:
        typeof b.enableAgentTools === "boolean" ? b.enableAgentTools : d.brain.enableAgentTools,
      fillerOnToolCall: typeof b.fillerOnToolCall === "boolean" ? b.fillerOnToolCall : d.brain.fillerOnToolCall,
      externalBrainTier: oneOf<ExternalBrainTier>(
        b.externalBrainTier,
        ["text-default", "text-quality"],
        d.brain.externalBrainTier,
      ),
      disableThinking: typeof b.disableThinking === "boolean" ? b.disableThinking : d.brain.disableThinking,
      systemPrompt: promptText || d.brain.systemPrompt,
    },
    stt: {
      provider: oneOf<SttProviderChoice>(
        migratedProvider,
        ["host-sensevoice", "voice-plugin"],
        d.stt.provider,
      ),
      language: oneOf<SttLanguageChoice>(s.language, ["auto", "zh", "en"], d.stt.language),
    },
    tts: {
      provider: oneOf<TtsProviderChoice>(
        migratedTtsProvider,
        ["system-speech", "local-tts", "wainao-tts"],
        d.tts.provider,
      ),
      voiceId: cleanText(t.voiceId, "", 128).trim(),
      cloudModel,
      cloudVoice,
      speed: cleanSpeed(t.speed, d.tts.speed),
      clauseStreaming: typeof t.clauseStreaming === "boolean" ? t.clauseStreaming : d.tts.clauseStreaming,
    },
    experience: {
      mood: oneOf<Os1Mood>(migratedMood, ["os1-crimson", "os1-auto", "host"], d.experience.mood),
      autoContinueListening:
        typeof e.autoContinueListening === "boolean" ? e.autoContinueListening : d.experience.autoContinueListening,
      bargeInEnabled: typeof e.bargeInEnabled === "boolean" ? e.bargeInEnabled : d.experience.bargeInEnabled,
      showSubtitles: typeof migratedSubtitles === "boolean" ? migratedSubtitles : d.experience.showSubtitles,
    },
  };
}

const cloneSettings = (val: VoiceChatSettings): VoiceChatSettings =>
  JSON.parse(JSON.stringify(val)) as VoiceChatSettings;

export class VoiceChatPreferencesStore {
  private current: VoiceChatSettings = cloneSettings(DEFAULT_VOICE_CHAT_SETTINGS);
  private readonly listeners = new Set<(settings: VoiceChatSettings) => void>();

  constructor(private readonly kv?: PrivateSettingsStore) {}

  get value(): VoiceChatSettings {
    return this.current;
  }

  async load(): Promise<VoiceChatSettings> {
    if (!this.kv) return this.current;
    const storedV2 = await this.kv.get<unknown>(STORAGE_KEY_V2);
    if (storedV2 !== undefined && storedV2 !== null) {
      this.current = normalizeVoiceChatSettings(storedV2);
      this.emit();
      return this.current;
    }
    const legacyV1 = await this.kv.get<unknown>(LEGACY_STORAGE_KEY_V1);
    if (legacyV1 !== undefined && legacyV1 !== null) {
      this.current = normalizeVoiceChatSettings(legacyV1);
      await this.kv.set(STORAGE_KEY_V2, this.current).catch(() => undefined);
      this.emit();
    }
    return this.current;
  }

  async save(next: VoiceChatSettings): Promise<VoiceChatSettings> {
    const normalized = normalizeVoiceChatSettings(next);
    if (this.kv) {
      await this.kv.set(STORAGE_KEY_V2, normalized);
    }
    this.current = normalized;
    this.emit();
    return normalized;
  }

  async reset(): Promise<VoiceChatSettings> {
    return this.save(cloneSettings(DEFAULT_VOICE_CHAT_SETTINGS));
  }

  subscribe(listener: (settings: VoiceChatSettings) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.current);
    }
  }
}
