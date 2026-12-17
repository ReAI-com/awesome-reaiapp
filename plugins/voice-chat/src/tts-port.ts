import type { AppContext } from "@reai/app-sdk/v1";
import {
  type TtsPort,
  type TtsSettings,
  WAINAO_DEFAULT_CLOUD_TTS_MODEL,
  WAINAO_DEFAULT_CLOUD_TTS_VOICE,
  WAINAO_GATEWAY_ORIGIN,
  WAINAO_TTS_ENDPOINT_ID,
  WAINAO_TTS_MAX_INPUT_BYTES,
  WAINAO_TTS_SPEECH_PATH,
} from "./types";

/**
 * 强引用池：防止 Safari / macOS WKWebView 的 JavaScriptCore 在播报中途将局部
 * SpeechSynthesisUtterance 垃圾回收导致 `onend` 永远不触发。
 */
const activeUtterancePin = new Set<SpeechSynthesisUtterance>();

function containsChinese(text: string): boolean {
  return /\p{Script=Han}/u.test(text);
}

function pickBestSystemVoice(
  voices: SpeechSynthesisVoice[],
  text: string,
  preferredVoiceId: string,
): SpeechSynthesisVoice | undefined {
  if (voices.length === 0) return undefined;
  const wantId = preferredVoiceId.trim().toLowerCase();
  if (wantId) {
    const matched = voices.find(
      (v) => v.voiceURI.toLowerCase().includes(wantId) || v.name.toLowerCase().includes(wantId),
    );
    if (matched) return matched;
  }

  const isZh = containsChinese(text);
  if (isZh) {
    const preferredNames = ["tingting", "ting-ting", "婷婷", "meijia", "美佳", "sinji", "善怡"];
    for (const name of preferredNames) {
      const hit = voices.find(
        (v) => v.lang.toLowerCase().startsWith("zh") && v.name.toLowerCase().includes(name),
      );
      if (hit) return hit;
    }
    return (
      voices.find((v) => v.lang.toLowerCase() === "zh-cn" && v.localService) ??
      voices.find((v) => v.lang.toLowerCase().startsWith("zh"))
    );
  }

  const preferredEn = ["samantha", "ava", "allison", "alex"];
  for (const name of preferredEn) {
    const hit = voices.find(
      (v) => v.lang.toLowerCase().startsWith("en") && v.name.toLowerCase().includes(name),
    );
    if (hit) return hit;
  }
  return voices.find((v) => v.lang.toLowerCase().startsWith("en"));
}

async function waitVoicesReady(synth: SpeechSynthesis, timeoutMs = 280): Promise<SpeechSynthesisVoice[]> {
  const immediate = synth.getVoices();
  if (immediate.length > 0) return immediate;
  return new Promise<SpeechSynthesisVoice[]>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      synth.removeEventListener?.("voiceschanged", finish);
      resolve(synth.getVoices());
    };
    const timer = setTimeout(finish, timeoutMs);
    synth.addEventListener?.("voiceschanged", finish, { once: true });
  });
}

/**
 * 本机系统语音合成（macOS WKWebView `speechSynthesis`）：
 * - 免配置、零网络依赖；
 * - 内置音节律动 + `onboundary` 真实边界脉冲驱动薄白环声波起伏；
 * - 内置 WKWebView `speaking/pending` 双重轮询与最大时长看门狗，绝不卡死对话状态机。
 */
export class SystemSpeechTtsPort implements TtsPort {
  readonly id = "system-speech" as const;

  constructor(private readonly getSettings: () => TtsSettings) {}

  async speak(
    text: string,
    onEnergy: (energy: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed || signal.aborted) return;

    const synth =
      typeof globalThis.speechSynthesis !== "undefined" ? globalThis.speechSynthesis : undefined;
    const UtteranceCtor =
      typeof globalThis.SpeechSynthesisUtterance !== "undefined"
        ? globalThis.SpeechSynthesisUtterance
        : undefined;

    const settings = this.getSettings();
    const speed = Math.min(1.3, Math.max(0.8, settings.speed || 1.0));

    // 无浏览器语音引擎（如单测或受限无声环境）时按字数节奏平滑完成，保证流水线可测且不阻塞
    if (!synth || !UtteranceCtor) {
      const simulatedMs = Math.min(1800, Math.max(120, Math.round((trimmed.length * 45) / speed)));
      onEnergy(0.52);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, simulatedMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
      onEnergy(0);
      return;
    }

    const voices = await waitVoicesReady(synth);
    if (signal.aborted) return;

    const utterance = new UtteranceCtor(trimmed);
    utterance.lang = containsChinese(trimmed) ? "zh-CN" : "en-US";
    utterance.rate = speed;
    const voice = pickBestSystemVoice(voices, trimmed, settings.voiceId);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang || utterance.lang;
    }

    activeUtterancePin.add(utterance);

    await new Promise<void>((resolve) => {
      let settled = false;
      let started = false;
      let boundaryPulse = 0.25;
      const startedAt = Date.now();
      const maxDurationMs = Math.max(4_500, Math.round((trimmed.length * 420) / speed) + 2_200);

      const finish = () => {
        if (settled) return;
        settled = true;
        activeUtterancePin.delete(utterance);
        clearInterval(cadenceTimer);
        clearTimeout(watchdogTimer);
        signal.removeEventListener("abort", onAbort);
        onEnergy(0);
        resolve();
      };

      const onAbort = () => {
        try {
          synth.cancel();
        } catch {
          // ignore
        }
        finish();
      };

      utterance.onstart = () => {
        started = true;
        boundaryPulse = 0.65;
      };
      utterance.onboundary = () => {
        boundaryPulse = 0.82;
      };
      utterance.onend = () => finish();
      utterance.onerror = () => finish();

      const cadenceTimer = setInterval(() => {
        if (settled) return;
        const elapsed = (Date.now() - startedAt) * 0.001;
        // WKWebView 偶发漏发 onend：若已开始且底层队列已空则平滑收敛；若超过 1.8s 仍未开始且无活动也收敛
        const engineBusy = synth.speaking || synth.pending;
        if (started && !engineBusy && Date.now() - startedAt > 260) {
          finish();
          return;
        }
        if (!started && !engineBusy && Date.now() - startedAt > 1_800) {
          finish();
          return;
        }
        boundaryPulse *= 0.78;
        const wave =
          0.32 +
          0.22 * Math.sin(elapsed * 7.4) +
          0.16 * Math.cos(elapsed * 11.2 + 0.7) +
          boundaryPulse * 0.45;
        onEnergy(Math.max(0.08, Math.min(1, wave)));
      }, 55);

      const watchdogTimer = setTimeout(() => {
        try {
          synth.cancel();
        } catch {
          // ignore
        }
        finish();
      }, maxDurationMs);

      signal.addEventListener("abort", onAbort, { once: true });

      try {
        if (synth.paused) {
          synth.resume();
        }
        synth.speak(utterance);
      } catch {
        finish();
      }
    });
  }

  stop(): void {
    activeUtterancePin.clear();
    try {
      globalThis.speechSynthesis?.cancel();
    } catch {
      // ignore
    }
  }
}

interface LocalTtsSynthReceipt {
  pickupToken: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number;
}

const utf8Encoder = new TextEncoder();

/** 按完整 Unicode 码点裁剪文本，使 UTF-8 字节数不超过网关上限。 */
export function clipUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (utf8Encoder.encode(text).byteLength <= maxBytes) return text;
  let total = 0;
  let out = "";
  for (const cp of text) {
    const len = utf8Encoder.encode(cp).byteLength;
    if (total + len > maxBytes) break;
    out += cp;
    total += len;
  }
  return out;
}

class WebAudioElementPlayer {
  private activeAudio: HTMLAudioElement | null = null;
  private activeAudioCtx: AudioContext | null = null;

  async play(options: {
    bytes: ArrayBuffer | Uint8Array;
    mimeType: string;
    playbackRate?: number;
    fallbackDurationMs?: number;
    onEnergy: (energy: number) => void;
    signal: AbortSignal;
  }): Promise<void> {
    const { bytes, mimeType, playbackRate, fallbackDurationMs, onEnergy, signal } = options;
    if (signal.aborted) return;
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (raw.byteLength === 0) return;

    if (typeof globalThis.Audio === "undefined" || typeof URL.createObjectURL !== "function") {
      const rate = Math.min(1.3, Math.max(0.8, playbackRate || 1.0));
      const simulatedMs = Math.min(1_800, Math.max(120, Math.round((fallbackDurationMs ?? 320) / rate)));
      onEnergy(0.45);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, simulatedMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      onEnergy(0);
      return;
    }

    const blobBytes = new Uint8Array(raw.byteLength);
    blobBytes.set(raw);
    const url = URL.createObjectURL(new Blob([blobBytes], { type: mimeType }));
    const audio = new Audio(url);
    if (typeof playbackRate === "number" && Number.isFinite(playbackRate)) {
      audio.playbackRate = Math.min(1.3, Math.max(0.8, playbackRate));
    }
    this.activeAudio = audio;

    let analyser: AnalyserNode | null = null;
    let timeData: Uint8Array | null = null;
    const AudioCtxCtor =
      typeof globalThis.AudioContext !== "undefined" ? globalThis.AudioContext : undefined;
    if (AudioCtxCtor) {
      try {
        const audioCtx = new AudioCtxCtor();
        this.activeAudioCtx = audioCtx;
        const source = audioCtx.createMediaElementSource(audio);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        analyser.connect(audioCtx.destination);
        timeData = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      } catch {
        analyser = null;
      }
    }

    try {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearInterval(meterTimer);
          clearTimeout(guardTimer);
          signal.removeEventListener("abort", onAbort);
          onEnergy(0);
          resolve();
        };
        const onAbort = () => {
          audio.pause();
          finish();
        };
        audio.onended = finish;
        audio.onerror = finish;
        signal.addEventListener("abort", onAbort, { once: true });

        const meterTimer = setInterval(() => {
          if (done) return;
          if (analyser && timeData) {
            analyser.getByteTimeDomainData(timeData);
            let sum = 0;
            for (let i = 0; i < timeData.length; i++) {
              const norm = (timeData[i]! - 128) / 128;
              sum += norm * norm;
            }
            const rms = Math.sqrt(sum / timeData.length);
            onEnergy(Math.min(1, rms * 4.5));
          } else {
            onEnergy(0.45);
          }
        }, 50);

        const guardTimer = setTimeout(
          finish,
          Math.max(4_000, (fallbackDurationMs || 4_000) + 2_500),
        );
        void audio.play().catch(finish);
      });
    } finally {
      if (this.activeAudio === audio) this.activeAudio = null;
      URL.revokeObjectURL(url);
      if (this.activeAudioCtx) {
        const c = this.activeAudioCtx;
        this.activeAudioCtx = null;
        await c.close().catch(() => undefined);
      }
    }
  }

  stop(): void {
    if (this.activeAudio) {
      this.activeAudio.pause();
      this.activeAudio = null;
    }
    if (this.activeAudioCtx) {
      const c = this.activeAudioCtx;
      this.activeAudioCtx = null;
      void c.close().catch(() => undefined);
    }
  }
}

/**
 * 调用「本地配音」插件提供的 `com.reai.local-tts/synthesize@1` 服务，
 * 并通过 Web Audio `AnalyserNode` 实时提取真实波形 RMS 驱动 OS1 薄白环。
 */
export class LocalTtsServicePort implements TtsPort {
  readonly id = "local-tts" as const;
  private readonly player = new WebAudioElementPlayer();

  constructor(private readonly ctx: Pick<AppContext, "services" | "evidence">) {}

  async speak(
    text: string,
    onEnergy: (energy: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const trimmed = text.trim().slice(0, 200);
    if (!trimmed || signal.aborted) return;

    const generated = await this.ctx.services.call<LocalTtsSynthReceipt>(
      "com.reai.local-tts/synthesize@1",
      "synthesize",
      { text: trimmed },
      { signal },
    );
    if (signal.aborted) return;

    const bytes = await this.ctx.evidence.fetch(generated.pickupToken);
    if (signal.aborted) return;

    await this.player.play({
      bytes,
      mimeType: generated.mimeType || "audio/wav",
      fallbackDurationMs: generated.durationMs || 3_000,
      onEnergy,
      signal,
    });
  }

  stop(): void {
    this.player.stop();
  }
}

/**
 * 外脑模型网关云端语音合成（`seed-tts-3-0` ephemeral 轻量路径）：
 * 经宿主 `http.fetch@1`（`auth.mode = "oauth_app"`）携带插件 OAuth 令牌请求
 * `POST /api/model-gateway/v1/audio/speech`，省略 `project_id` 与 `Idempotency-Key`
 * 直接返回音频字节播放，零项目存储垃圾文件，并用真实 RMS 声波驱动 OS1 白环。
 */
export class WainaoGatewayTtsPort implements TtsPort {
  readonly id = "wainao-tts" as const;
  private readonly player = new WebAudioElementPlayer();
  private inFlightAbort: AbortController | null = null;

  constructor(
    private readonly ctx: Pick<AppContext, "http">,
    private readonly getSettings: () => TtsSettings,
  ) {}

  async speak(
    text: string,
    onEnergy: (energy: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const boundedInput = clipUtf8Bytes(text.trim(), WAINAO_TTS_MAX_INPUT_BYTES);
    if (!boundedInput || signal.aborted) return;

    const settings = this.getSettings();
    const model =
      settings.cloudModel === WAINAO_DEFAULT_CLOUD_TTS_MODEL
        ? settings.cloudModel
        : WAINAO_DEFAULT_CLOUD_TTS_MODEL;
    const voice =
      settings.cloudVoice === WAINAO_DEFAULT_CLOUD_TTS_VOICE
        ? settings.cloudVoice
        : WAINAO_DEFAULT_CLOUD_TTS_VOICE;

    const controller = new AbortController();
    this.inFlightAbort = controller;
    const forwardAbort = () => controller.abort();
    signal.addEventListener("abort", forwardAbort, { once: true });

    try {
      const response = await this.ctx.http.fetch(`${WAINAO_GATEWAY_ORIGIN}${WAINAO_TTS_SPEECH_PATH}`, {
        endpointId: WAINAO_TTS_ENDPOINT_ID,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          voice,
          input: boundedInput,
          response_format: "mp3",
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        throw new Error(`WAINAO_TTS_HTTP_${response.status}`);
      }

      const audioBytes = new Uint8Array(await response.arrayBuffer());
      if (controller.signal.aborted) return;
      if (audioBytes.byteLength === 0) {
        throw new Error("WAINAO_TTS_EMPTY_AUDIO");
      }

      const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || "audio/mpeg";
      await this.player.play({
        bytes: audioBytes,
        mimeType,
        playbackRate: settings.speed,
        fallbackDurationMs: Math.max(1_200, boundedInput.length * 140),
        onEnergy,
        signal: controller.signal,
      });
    } finally {
      signal.removeEventListener("abort", forwardAbort);
      if (this.inFlightAbort === controller) {
        this.inFlightAbort = null;
      }
    }
  }

  stop(): void {
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
    this.player.stop();
  }
}

/**
 * 智能语音合成路由：
 * 默认走本机系统语音（零配置即说）；支持用户选择外脑网关 Seed TTS 3.0（ephemeral OAuth 通道）
 * 或「本地配音」音色服务，并在未授权、未登录或配额不足时自动回退系统语音。
 */
export class SmartTtsRouter implements TtsPort {
  private readonly systemPort: SystemSpeechTtsPort;
  private readonly localPort: LocalTtsServicePort;
  private readonly cloudPort: WainaoGatewayTtsPort;

  constructor(
    ctx: Pick<AppContext, "services" | "evidence" | "http">,
    private readonly getSettings: () => TtsSettings,
  ) {
    this.systemPort = new SystemSpeechTtsPort(getSettings);
    this.localPort = new LocalTtsServicePort(ctx);
    this.cloudPort = new WainaoGatewayTtsPort(ctx, getSettings);
  }

  get id() {
    return this.getSettings().provider;
  }

  async speak(
    text: string,
    onEnergy: (energy: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const provider = this.getSettings().provider;
    if (provider === "wainao-tts") {
      try {
        await this.cloudPort.speak(text, onEnergy, signal);
        return;
      } catch {
        if (signal.aborted) return;
      }
    } else if (provider === "local-tts") {
      try {
        await this.localPort.speak(text, onEnergy, signal);
        return;
      } catch {
        if (signal.aborted) return;
      }
    }
    await this.systemPort.speak(text, onEnergy, signal);
  }

  stop(): void {
    this.cloudPort.stop();
    this.localPort.stop();
    this.systemPort.stop();
  }
}
