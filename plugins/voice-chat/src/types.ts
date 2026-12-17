export type BrainMode = "agent-service" | "external-brain";
export type AgentRuntimeChoice = "auto" | "pi";
export type AgentMemoryMode = "session" | "one-shot";
export type ExternalBrainTier = "text-default" | "text-quality";

export type SttProviderChoice = "host-sensevoice" | "voice-plugin";
export type SttLanguageChoice = "auto" | "zh" | "en";

export type TtsProviderChoice = "system-speech" | "local-tts" | "wainao-tts";

export const WAINAO_GATEWAY_ORIGIN = "https://block2-api.wainao.chat";
export const WAINAO_TTS_ENDPOINT_ID = "wainao-tts";
export const WAINAO_TTS_SPEECH_PATH = "/api/model-gateway/v1/audio/speech";
export const WAINAO_DEFAULT_CLOUD_TTS_MODEL = "seed-tts-3-0";
export const WAINAO_DEFAULT_CLOUD_TTS_VOICE = "multi_female_tuanzi_v3_uranus_bigtts";
export const WAINAO_TTS_MAX_INPUT_BYTES = 4096;

export type Os1Mood = "os1-crimson" | "os1-auto" | "host";

export type OrbState = "idle" | "connecting" | "listening" | "thinking" | "speaking";

export interface BrainSettings {
  mode: BrainMode;
  agentRuntime: AgentRuntimeChoice;
  agentMemory: AgentMemoryMode;
  enableAgentTools: boolean;
  fillerOnToolCall: boolean;
  externalBrainTier: ExternalBrainTier;
  disableThinking: boolean;
  systemPrompt: string;
}

export interface SttSettings {
  provider: SttProviderChoice;
  language: SttLanguageChoice;
}

export interface TtsSettings {
  provider: TtsProviderChoice;
  voiceId: string;
  cloudModel: string;
  cloudVoice: string;
  speed: number;
  clauseStreaming: boolean;
}

export interface ExperienceSettings {
  mood: Os1Mood;
  autoContinueListening: boolean;
  bargeInEnabled: boolean;
  showSubtitles: boolean;
}

export interface VoiceChatSettings {
  schemaVersion: 2;
  brain: BrainSettings;
  stt: SttSettings;
  tts: TtsSettings;
  experience: ExperienceSettings;
}

export interface SttCaptureCallbacks {
  onListeningReady?(routeSource: string): void;
  onInputEnergy?(energy: number): void;
  onSpeechStart?(startMs: number): void;
  onSpeechEnd?(): void;
}

export interface SttPort {
  readonly id: SttProviderChoice;
  captureUtterance(
    signal: AbortSignal,
    callbacks?: SttCaptureCallbacks,
    resumeSpeechStartMs?: number,
    notBeforeMs?: number,
  ): Promise<{ text: string }>;
  watchForBargeIn?(signal: AbortSignal, onEnergy?: (energy: number) => void): Promise<number | null>;
  release(): Promise<void>;
}

export interface BrainTurnCallbacks {
  onDelta?(deltaText: string): void;
  onToolStarted?(toolName: string): void;
  onWaitingUser?(label: string | null): void;
}

export interface BrainPort {
  readonly id: BrainMode;
  runTurn(
    userText: string,
    callbacks: BrainTurnCallbacks,
    signal: AbortSignal,
  ): Promise<{ text: string; channelLabel?: string }>;
  resetSession(): Promise<void>;
}

export interface TtsPort {
  readonly id: TtsProviderChoice;
  speak(text: string, onEnergy: (energy: number) => void, signal: AbortSignal): Promise<void>;
  stop(): void;
}

export interface VoiceSessionSnapshot {
  orbState: OrbState;
  paused: boolean;
  hearingSpeech: boolean;
  transcribing: boolean;
  waitingUserLabel: string | null;
  subtitleText: string;
  subtitleRole: "user" | "assistant" | null;
  statusCode: string | null;
  statusDetail: string | null;
  permissionBlocked: boolean;
  managedResourceBlocked: boolean;
  activeBrainLabel: string | null;
  audioRouteSource: string | null;
  turnCount: number;
}
