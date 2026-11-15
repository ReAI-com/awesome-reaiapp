import type {
  AppContext,
  AudioClipRef,
  AudioConsumerReceipt,
} from "@reai/app-sdk/v1";
import { isMeaningfulTranscript } from "./spoken-text";
import type {
  SttCaptureCallbacks,
  SttPort,
  SttSettings,
} from "./types";

const READ_CHUNK_BYTES = 262_144;
const SAMPLE_RATE_HZ = 16_000;
const SAMPLES_PER_MS = SAMPLE_RATE_HZ / 1_000;
const SUBFRAME_MS = 50;
const SUBFRAME_SAMPLES = SUBFRAME_MS * SAMPLES_PER_MS; // 800 samples @ 16kHz

// 自适应时间窗：兼顾对话期低延迟与 24/7 全天候挂机不触发 Host 256 ops/5min 与 256 ranges/10min 预算上限
const ACTIVE_SPEECH_WINDOW_MS = 900;
const HOT_TURN_WINDOW_MS = 1_350;
const WARM_STANDBY_WINDOW_MS = 2_500;
const LONG_STANDBY_WINDOW_MS = 4_400;
const HOT_TURN_HOLD_MS = 10_000;
const WARM_STANDBY_HOLD_MS = 25_000;
const BARGE_IN_WINDOW_MS = 950;

const PROBE_CUSHION_MS = 30;
const SILENCE_END_MS = 620;
const MIN_SPEECH_ONSET_MS = 130;
const PRE_ROLL_MS = 240;
const POST_ROLL_MS = 240;
const MAX_UTTERANCE_MS = 28_000;
const TRANSCRIBE_POLL_MS = 75;
const TRANSCRIBE_TIMEOUT_MS = 45_000;
const SOURCE_RECOVERY_RETRY_MS = 480;
const SOURCE_RECOVERY_MAX_ATTEMPTS = 12;
const BARGE_IN_ONSET_SKIP_MS = 180;
const BARGE_IN_MIN_VOICED_MS = 220;

// Host `clip_refs.rs` 预算模型：每 appId 5 分钟最多 256 条操作记录、10 分钟最多 256 个 Range
const BUDGET_OP_RETENTION_MS = 302_000;
const BUDGET_RANGE_RETENTION_MS = 602_000;
const BUDGET_OP_SOFT_GOVERN = 175;
const BUDGET_RANGE_SOFT_GOVERN = 190;
const BUDGET_OP_SAFE_CEILING = 236;
const BUDGET_RANGE_SAFE_CEILING = 240;
const BUDGET_RECOVERY_SLEEP_MS = 3_200;

export interface SttClockPorts {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  requestId(): string;
}

const defaultClockPorts: SttClockPorts = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted || ms <= 0) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
  requestId: () => `vc-audio-${crypto.randomUUID()}`,
};

export function extractErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : "UNKNOWN_ERROR";
}

export function computePcmRmsAndPeak(pcm: Float32Array): { rms: number; peak: number } {
  if (pcm.length === 0) return { rms: 0, peak: 0 };
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]!;
    const abs = v < 0 ? -v : v;
    if (abs > peak) peak = abs;
    sumSq += v * v;
  }
  return { rms: Math.sqrt(sumSq / pcm.length), peak };
}

function sliceClipPcmToWindow(
  pcm: Float32Array,
  clip: Partial<AudioClipRef>,
  windowStartMs: number,
  windowEndMs: number,
): Float32Array {
  if (
    typeof clip.effectiveStartMs === "number" &&
    typeof clip.effectiveEndMs === "number" &&
    clip.effectiveEndMs > clip.effectiveStartMs
  ) {
    const expectedSamples = Math.round((clip.effectiveEndMs - clip.effectiveStartMs) * SAMPLES_PER_MS);
    if (Math.abs(pcm.length - expectedSamples) <= 64) {
      const startSample = Math.max(
        0,
        Math.min(pcm.length, Math.round((windowStartMs - clip.effectiveStartMs) * SAMPLES_PER_MS)),
      );
      const endSample = Math.max(
        startSample,
        Math.min(pcm.length, Math.round((windowEndMs - clip.effectiveStartMs) * SAMPLES_PER_MS)),
      );
      if (endSample > startSample) {
        return pcm.subarray(startSample, endSample);
      }
    }
  }
  return pcm;
}

interface SubframeSpan {
  startMs: number;
  endMs: number;
  durationMs: number;
  rms: number;
  peak: number;
}

function splitPcmIntoSubframes(
  pcm: Float32Array,
  windowStartMs: number,
  windowEndMs: number,
): SubframeSpan[] {
  const totalMs = Math.max(1, windowEndMs - windowStartMs);
  if (pcm.length < SUBFRAME_SAMPLES * 2) {
    const { rms, peak } = computePcmRmsAndPeak(pcm);
    return [
      {
        startMs: windowStartMs,
        endMs: windowEndMs,
        durationMs: totalMs,
        rms,
        peak,
      },
    ];
  }

  const frameCount = Math.max(1, Math.round(pcm.length / SUBFRAME_SAMPLES));
  const spans: SubframeSpan[] = [];
  for (let idx = 0; idx < frameCount; idx++) {
    const s0 = Math.floor((idx * pcm.length) / frameCount);
    const s1 = idx === frameCount - 1 ? pcm.length : Math.floor(((idx + 1) * pcm.length) / frameCount);
    const t0 = windowStartMs + (totalMs * idx) / frameCount;
    const t1 = idx === frameCount - 1 ? windowEndMs : windowStartMs + (totalMs * (idx + 1)) / frameCount;
    const { rms, peak } = computePcmRmsAndPeak(pcm.subarray(s0, s1));
    spans.push({
      startMs: t0,
      endMs: t1,
      durationMs: Math.max(1, t1 - t0),
      rms,
      peak,
    });
  }
  return spans;
}

async function decodeClipPcm(
  audioClips: AppContext["audioClips"],
  clip: AudioClipRef,
  requestId: () => string,
): Promise<Float32Array> {
  if (clip.sizeBytes <= 0) return new Float32Array(0);
  const bytes = new Uint8Array(clip.sizeBytes);
  let offset = 0;
  while (offset < clip.sizeBytes) {
    const chunk = await audioClips.read({
      requestId: requestId(),
      clipId: clip.clipId,
      offset,
      maxBytes: READ_CHUNK_BYTES,
    });
    const raw = atob(chunk.bodyBase64);
    const len = raw.length;
    if (offset + len > bytes.length) break;
    for (let i = 0; i < len; i++) {
      bytes[offset + i] = raw.charCodeAt(i);
    }
    offset += len;
    if (chunk.eof || len === 0) break;
  }
  const alignedSamples = Math.floor(offset / 4);
  return new Float32Array(bytes.buffer, 0, alignedSamples);
}

type WindowInspectDecision =
  | { kind: "continue" }
  | { kind: "transcribe-this-clip" }
  | { kind: "transcribe-range"; startMs: number; endMs: number };

type SampleWindowResult =
  | { status: "continue" }
  | { status: "transcribed-clip"; transcript: string }
  | { status: "transcribe-range"; startMs: number; endMs: number }
  | { status: "retry" }
  | { status: "reacquire" }
  | { status: "budget-wait" };

/**
 * 基于 Host `audio.capture@1` + `audio.clips@1` 的连续免手触子帧 VAD + 本地 SenseVoice 转写端口：
 * - 不触发任何系统悬浮窗、不需要用户点击开始或结束；
 * - 在单个音频片段内部按 50ms（800 采样点 @16kHz）子帧分辨率做起音、尾音停顿与实时能量检测；
 * - 当整句发言与停顿落在同一采样片段内时，直接复用该片段调用 SenseVoice 转写（仅耗 4 条 op / 1 个 range）；
 * - 内置对齐 Host `clip_refs.rs`（256 ops/5min、256 ranges/10min）的自适应时间窗与滚动预算调速器，全天候挂机永不触发 `AUDIO_BUDGET_EXCEEDED`；
 * - 针对实体键盘 USB HID / BLE 偶发 `stream_lease_lost` 内置自动退避重连。
 */
export class HostAudioClipsVadSttPort implements SttPort {
  readonly id = "host-sensevoice" as const;

  private consumer: AudioConsumerReceipt | null = null;
  private approvedFloorMs = 0;
  private noiseFloor = 0.0038;
  private consecutiveModelFailures = 0;
  private readonly opTimestamps: number[] = [];
  private readonly rangeTimestamps: number[] = [];
  private lastActiveTurnAtMs = -Infinity;

  constructor(
    private readonly ctx: Pick<AppContext, "audioCapture" | "audioClips">,
    private readonly ports: SttClockPorts = defaultClockPorts,
    private readonly options: {
      probeWindowMs?: number;
      bargeInWindowMs?: number;
      silenceEndMs?: number;
      initialWarmupMs?: number;
      sourceRecoveryRetryMs?: number;
      sourceRecoveryMaxAttempts?: number;
    } = {},
  ) {}

  private pruneBudgetLedgers(now: number): void {
    const opCutoff = now - BUDGET_OP_RETENTION_MS;
    while (this.opTimestamps.length > 0 && this.opTimestamps[0]! <= opCutoff) {
      this.opTimestamps.shift();
    }
    const rangeCutoff = now - BUDGET_RANGE_RETENTION_MS;
    while (this.rangeTimestamps.length > 0 && this.rangeTimestamps[0]! <= rangeCutoff) {
      this.rangeTimestamps.shift();
    }
  }

  private recordOp(count = 1): void {
    const now = this.ports.now();
    this.pruneBudgetLedgers(now);
    for (let i = 0; i < count; i++) {
      this.opTimestamps.push(now);
    }
  }

  private recordRange(): void {
    const now = this.ports.now();
    this.pruneBudgetLedgers(now);
    this.rangeTimestamps.push(now);
  }

  private async waitForBudgetHeadroom(
    signal: AbortSignal,
    neededOps = 4,
    neededRanges = 1,
  ): Promise<void> {
    while (!signal.aborted) {
      const now = this.ports.now();
      this.pruneBudgetLedgers(now);
      const opLimit = BUDGET_OP_SAFE_CEILING - neededOps;
      const rangeLimit = BUDGET_RANGE_SAFE_CEILING - neededRanges;
      const overOps = this.opTimestamps.length - opLimit;
      const overRanges = this.rangeTimestamps.length - rangeLimit;
      if (overOps <= 0 && overRanges <= 0) {
        return;
      }
      const waitOpMs =
        overOps > 0
          ? Math.max(80, this.opTimestamps[Math.min(this.opTimestamps.length - 1, overOps - 1)]! + BUDGET_OP_RETENTION_MS - now)
          : 0;
      const waitRangeMs =
        overRanges > 0
          ? Math.max(
              80,
              this.rangeTimestamps[Math.min(this.rangeTimestamps.length - 1, overRanges - 1)]! +
                BUDGET_RANGE_RETENTION_MS -
                now,
            )
          : 0;
      const sleepMs = Math.min(5_500, Math.max(120, waitOpMs, waitRangeMs));
      await this.ports.sleep(sleepMs, signal);
    }
  }

  private selectProbeWindowMs(inSpeech: boolean): number {
    if (this.options.probeWindowMs !== undefined) {
      return this.options.probeWindowMs;
    }
    const now = this.ports.now();
    this.pruneBudgetLedgers(now);

    let desiredMs: number;
    if (inSpeech) {
      desiredMs = ACTIVE_SPEECH_WINDOW_MS;
    } else {
      const idleMs = Math.max(0, now - this.lastActiveTurnAtMs);
      if (idleMs < HOT_TURN_HOLD_MS) {
        desiredMs = HOT_TURN_WINDOW_MS;
      } else if (idleMs < WARM_STANDBY_HOLD_MS) {
        desiredMs = WARM_STANDBY_WINDOW_MS;
      } else {
        desiredMs = LONG_STANDBY_WINDOW_MS;
      }
    }

    if (
      !inSpeech &&
      (this.opTimestamps.length >= BUDGET_OP_SOFT_GOVERN ||
        this.rangeTimestamps.length >= BUDGET_RANGE_SOFT_GOVERN)
    ) {
      const horizonMs = 60_000;
      const opsExpiringSoon = this.opTimestamps.filter(
        (ts) => ts + BUDGET_OP_RETENTION_MS <= now + horizonMs,
      ).length;
      const rangesExpiringSoon = this.rangeTimestamps.filter(
        (ts) => ts + BUDGET_RANGE_RETENTION_MS <= now + horizonMs,
      ).length;
      const availClipsByOps = Math.max(
        4,
        Math.floor((BUDGET_OP_SAFE_CEILING - this.opTimestamps.length + opsExpiringSoon) / 3),
      );
      const availClipsByRanges = Math.max(
        4,
        BUDGET_RANGE_SAFE_CEILING - this.rangeTimestamps.length + rangesExpiringSoon,
      );
      const governedMs = Math.min(
        5_200,
        Math.ceil(horizonMs / Math.min(availClipsByOps, availClipsByRanges)),
      );
      desiredMs = Math.max(desiredMs, governedMs);
    }

    return desiredMs;
  }

  private async ensureConsumer(signal: AbortSignal): Promise<AudioConsumerReceipt> {
    if (this.consumer) return this.consumer;

    const retryMs = this.options.sourceRecoveryRetryMs ?? SOURCE_RECOVERY_RETRY_MS;
    const maxAttempts = Math.max(
      1,
      this.options.sourceRecoveryMaxAttempts ?? SOURCE_RECOVERY_MAX_ATTEMPTS,
    );

    let lastUnavailableError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) {
        throw Object.assign(new Error("Audio capture cancelled"), { code: "AUDIO_CANCELLED" });
      }

      let receipt: AudioConsumerReceipt;
      try {
        receipt = await this.ctx.audioCapture.acquire({
          requestId: this.ports.requestId(),
          purpose: "voice-chat-handsfree",
        });
      } catch (error) {
        const code = extractErrorCode(error);
        if (code === "AUDIO_SOURCE_UNAVAILABLE" && attempt < maxAttempts && !signal.aborted) {
          lastUnavailableError = error;
          await this.ports.sleep(retryMs, signal);
          continue;
        }
        throw error;
      }

      if (signal.aborted) {
        await this.ctx.audioCapture
          .release({ requestId: this.ports.requestId(), consumerId: receipt.consumerId })
          .catch(() => undefined);
        throw Object.assign(new Error("Audio capture cancelled"), { code: "AUDIO_CANCELLED" });
      }

      if (receipt.route.permission === "required" || receipt.route.permission === "denied") {
        await this.ctx.audioCapture
          .release({ requestId: this.ports.requestId(), consumerId: receipt.consumerId })
          .catch(() => undefined);
        throw Object.assign(new Error("Microphone permission required"), {
          code:
            receipt.route.permission === "denied"
              ? "AUDIO_PERMISSION_DENIED"
              : "AUDIO_PERMISSION_REQUIRED",
        });
      }

      if (receipt.route.source === "unavailable") {
        await this.ctx.audioCapture
          .release({ requestId: this.ports.requestId(), consumerId: receipt.consumerId })
          .catch(() => undefined);
        lastUnavailableError = Object.assign(new Error("Audio input unavailable"), {
          code: "AUDIO_SOURCE_UNAVAILABLE",
        });
        if (attempt < maxAttempts && !signal.aborted) {
          await this.ports.sleep(retryMs, signal);
          continue;
        }
        throw lastUnavailableError;
      }

      this.consumer = receipt;
      // 刚申请消费者时等待首批 PCM 帧进入时间轴，并记录本消费者可合法回读的最早时间下界
      const warmupMs = this.options.initialWarmupMs ?? 180;
      this.approvedFloorMs = this.ports.now();
      if (warmupMs > 0) {
        await this.ports.sleep(warmupMs, signal);
      }
      return receipt;
    }

    throw (
      lastUnavailableError ??
      Object.assign(new Error("Audio input unavailable"), { code: "AUDIO_SOURCE_UNAVAILABLE" })
    );
  }

  private async transcribeOpenClip(clipId: string, signal: AbortSignal): Promise<string> {
    this.recordOp();
    let job = await this.ctx.audioClips.transcribe({
      requestId: this.ports.requestId(),
      clipId,
      idempotencyKey: `vc-utt-${crypto.randomUUID()}`,
    });
    const deadline = this.ports.now() + TRANSCRIBE_TIMEOUT_MS;
    while (job.state === "queued" || job.state === "running") {
      if (signal.aborted) return "";
      if (this.ports.now() >= deadline) {
        throw Object.assign(new Error("Local transcription timed out"), { code: "AUDIO_QUEUE_FULL" });
      }
      await this.ports.sleep(TRANSCRIBE_POLL_MS, signal);
      job = await this.ctx.audioClips.transcriptionStatus({
        requestId: this.ports.requestId(),
        jobId: job.jobId,
      });
    }
    if (signal.aborted) return "";
    if (job.state !== "complete") {
      const errCode = job.errorCode ?? "AUDIO_TRANSCRIBE_FAILED";
      if (errCode === "AUDIO_SOURCE_UNAVAILABLE") {
        this.consecutiveModelFailures += 1;
        if (this.consecutiveModelFailures < 2) {
          return "";
        }
        throw Object.assign(
          new Error("本机 SenseVoice 语音识别模型尚未就绪，请在语音输入法设置中下载本地识别模型"),
          { code: "LOCAL_STT_MODEL_UNAVAILABLE" },
        );
      }
      throw Object.assign(new Error(`Transcription failed: ${errCode}`), {
        code: errCode,
      });
    }
    this.consecutiveModelFailures = 0;
    return (job.transcript ?? "").trim();
  }

  private async sampleAndInspectWindow(
    consumerId: string,
    windowStartMs: number,
    windowEndMs: number,
    signal: AbortSignal,
    inspect: (clip: AudioClipRef, pcmWindow: Float32Array) => WindowInspectDecision,
    onBeforeDirectTranscribe?: () => void,
  ): Promise<SampleWindowResult> {
    await this.waitForBudgetHeadroom(signal, 4, 1);
    if (signal.aborted) return { status: "retry" };

    let rangeId: string | undefined;
    let clip: AudioClipRef | undefined;
    try {
      this.recordOp();
      this.recordRange();
      const started = await this.ctx.audioClips.start({
        requestId: this.ports.requestId(),
        consumerId,
        startMs: windowStartMs,
      });
      rangeId = started.rangeId;

      const waitMs = windowEndMs + PROBE_CUSHION_MS - this.ports.now();
      if (waitMs > 0) {
        await this.ports.sleep(waitMs, signal);
      }
      if (signal.aborted) return { status: "retry" };

      this.recordOp();
      clip = await this.ctx.audioClips.finish({
        requestId: this.ports.requestId(),
        rangeId,
        endMs: windowEndMs,
      });
      rangeId = undefined;

      const fullPcm = await decodeClipPcm(this.ctx.audioClips, clip, () => this.ports.requestId());
      const pcmWindow = sliceClipPcmToWindow(fullPcm, clip, windowStartMs, windowEndMs);
      const decision = inspect(clip, pcmWindow);

      if (decision.kind === "transcribe-this-clip") {
        onBeforeDirectTranscribe?.();
        const transcript = await this.transcribeOpenClip(clip.clipId, signal);
        return { status: "transcribed-clip", transcript };
      }
      if (decision.kind === "transcribe-range") {
        return {
          status: "transcribe-range",
          startMs: decision.startMs,
          endMs: decision.endMs,
        };
      }
      return { status: "continue" };
    } catch (error) {
      const code = extractErrorCode(error);
      if (code === "AUDIO_BUDGET_EXCEEDED") {
        return { status: "budget-wait" };
      }
      if (code === "AUDIO_CONSUMER_STALE" || code === "AUDIO_SOURCE_UNAVAILABLE") {
        return { status: "reacquire" };
      }
      if (code === "AUDIO_RANGE_UNAVAILABLE" || code === "AUDIO_CANCELLED") {
        return { status: "retry" };
      }
      throw error;
    } finally {
      if (clip) {
        this.recordOp();
        await this.ctx.audioClips
          .release({ requestId: this.ports.requestId(), clipId: clip.clipId })
          .catch(() => undefined);
      } else if (rangeId) {
        this.recordOp();
        await this.ctx.audioClips
          .cancel({ requestId: this.ports.requestId(), rangeId })
          .catch(() => undefined);
      }
    }
  }

  private async transcribeRange(
    consumerId: string,
    startMs: number,
    endMs: number,
    signal: AbortSignal,
  ): Promise<{ transcript: string; needsReacquire?: boolean; budgetWait?: boolean }> {
    await this.waitForBudgetHeadroom(signal, 4, 1);
    if (signal.aborted) return { transcript: "" };

    let rangeId: string | undefined;
    let clip: AudioClipRef | undefined;
    const safeStart = Math.max(this.approvedFloorMs, Math.floor(startMs));
    const safeEnd = Math.max(safeStart + 120, Math.ceil(endMs));

    try {
      try {
        try {
          this.recordOp();
          this.recordRange();
          rangeId = (
            await this.ctx.audioClips.start({
              requestId: this.ports.requestId(),
              consumerId,
              startMs: safeStart,
            })
          ).rangeId;
        } catch (error) {
          if (extractErrorCode(error) !== "AUDIO_RANGE_UNAVAILABLE") throw error;
          const fallbackStart = Math.min(safeEnd - 100, safeStart + 240);
          this.recordOp();
          this.recordRange();
          rangeId = (
            await this.ctx.audioClips.start({
              requestId: this.ports.requestId(),
              consumerId,
              startMs: fallbackStart,
            })
          ).rangeId;
        }

        const waitMs = safeEnd + PROBE_CUSHION_MS - this.ports.now();
        if (waitMs > 0) {
          await this.ports.sleep(waitMs, signal);
        }
        if (signal.aborted) return { transcript: "" };

        this.recordOp();
        clip = await this.ctx.audioClips.finish({
          requestId: this.ports.requestId(),
          rangeId,
          endMs: safeEnd,
        });
        rangeId = undefined;
      } catch (sliceError) {
        const code = extractErrorCode(sliceError);
        if (code === "AUDIO_BUDGET_EXCEEDED") {
          return { transcript: "", budgetWait: true };
        }
        if (
          code === "AUDIO_CONSUMER_STALE" ||
          code === "AUDIO_SOURCE_UNAVAILABLE" ||
          code === "AUDIO_RANGE_UNAVAILABLE"
        ) {
          return { transcript: "", needsReacquire: true };
        }
        throw sliceError;
      }

      if (signal.aborted) return { transcript: "" };

      try {
        const transcript = await this.transcribeOpenClip(clip.clipId, signal);
        return { transcript };
      } catch (sttError) {
        if (extractErrorCode(sttError) === "AUDIO_BUDGET_EXCEEDED") {
          return { transcript: "", budgetWait: true };
        }
        throw sttError;
      }
    } finally {
      if (clip) {
        this.recordOp();
        await this.ctx.audioClips
          .release({ requestId: this.ports.requestId(), clipId: clip.clipId })
          .catch(() => undefined);
      } else if (rangeId) {
        this.recordOp();
        await this.ctx.audioClips
          .cancel({ requestId: this.ports.requestId(), rangeId })
          .catch(() => undefined);
      }
    }
  }

  async captureUtterance(
    signal: AbortSignal,
    callbacks?: SttCaptureCallbacks,
    resumeSpeechStartMs?: number,
    notBeforeMs?: number,
  ): Promise<{ text: string }> {
    const silenceTargetMs = this.options.silenceEndMs ?? SILENCE_END_MS;
    this.lastActiveTurnAtMs = this.ports.now();

    let consumer = await this.ensureConsumer(signal);
    callbacks?.onListeningReady?.(consumer.route.source);

    const guardFloorMs =
      resumeSpeechStartMs === undefined && notBeforeMs !== undefined ? notBeforeMs : 0;
    const waitGuardMs = guardFloorMs - this.ports.now();
    if (waitGuardMs > 0) {
      await this.ports.sleep(Math.min(waitGuardMs, 400), signal);
      if (signal.aborted) {
        throw Object.assign(new Error("Listening stopped"), { code: "AUDIO_CANCELLED" });
      }
    }

    let cursorMs = Math.max(this.approvedFloorMs, this.ports.now() - 40, guardFloorMs);
    let inSpeech = resumeSpeechStartMs !== undefined;
    let speechStartMs =
      resumeSpeechStartMs !== undefined
        ? Math.max(this.approvedFloorMs, resumeSpeechStartMs - PRE_ROLL_MS)
        : 0;
    let lastVoiceEndMs = resumeSpeechStartMs ?? cursorMs;
    let silenceAccumMs = 0;
    let pendingOnsetMs = 0;
    let pendingOnsetStartMs = 0;
    let consecutiveRangeRetries = 0;

    const resetSpeechTracking = () => {
      inSpeech = false;
      speechStartMs = 0;
      lastVoiceEndMs = cursorMs;
      silenceAccumMs = 0;
      pendingOnsetMs = 0;
      pendingOnsetStartMs = 0;
    };

    if (inSpeech) {
      callbacks?.onSpeechStart?.(speechStartMs);
    }

    while (!signal.aborted) {
      const windowMs = this.selectProbeWindowMs(inSpeech);
      const windowStartMs = Math.max(this.approvedFloorMs, cursorMs);
      const windowEndMs = windowStartMs + windowMs;
      const wasInSpeechBeforeWindow = inSpeech;

      const outcome = await this.sampleAndInspectWindow(
        consumer.consumerId,
        windowStartMs,
        windowEndMs,
        signal,
        (clip, pcmWindow) => {
          const subframes = splitPcmIntoSubframes(pcmWindow, windowStartMs, windowEndMs);
          let maxVisualEnergy = 0;

          for (const sf of subframes) {
            const onsetThreshold = Math.max(0.011, this.noiseFloor * 2.8);
            const holdThreshold = Math.max(0.0075, this.noiseFloor * 2.0);
            const isStrong = sf.rms >= onsetThreshold * 1.45 || sf.peak >= 0.085;
            const isVoice = inSpeech
              ? sf.rms >= holdThreshold || sf.peak >= 0.055
              : sf.rms >= onsetThreshold && sf.peak >= 0.032;

            if (!inSpeech && !isVoice) {
              this.noiseFloor = Math.min(
                0.025,
                Math.max(0.0015, this.noiseFloor * 0.94 + sf.rms * 0.06),
              );
            }

            const visual = Math.max(0, Math.min(1, (sf.rms - this.noiseFloor * 0.85) * 18));
            if (visual > maxVisualEnergy) {
              maxVisualEnergy = visual;
            }

            if (!inSpeech) {
              if (isVoice) {
                if (pendingOnsetMs <= 0) {
                  pendingOnsetStartMs = sf.startMs;
                }
                pendingOnsetMs += sf.durationMs;
                const strongOnsetMinMs = sf.durationMs >= 120 ? sf.durationMs : 95;
                const triggered =
                  pendingOnsetMs >= MIN_SPEECH_ONSET_MS ||
                  (isStrong && pendingOnsetMs >= strongOnsetMinMs);
                if (triggered) {
                  inSpeech = true;
                  speechStartMs = Math.max(
                    this.approvedFloorMs,
                    Math.floor(pendingOnsetStartMs - PRE_ROLL_MS),
                  );
                  lastVoiceEndMs = sf.endMs;
                  silenceAccumMs = 0;
                  this.lastActiveTurnAtMs = this.ports.now();
                  callbacks?.onSpeechStart?.(speechStartMs);
                }
              } else {
                pendingOnsetMs = 0;
              }
              continue;
            }

            if (isVoice) {
              lastVoiceEndMs = sf.endMs;
              silenceAccumMs = 0;
              this.lastActiveTurnAtMs = this.ports.now();
            } else {
              silenceAccumMs += sf.durationMs;
            }
          }

          callbacks?.onInputEnergy?.(maxVisualEnergy);

          if (!inSpeech) {
            return { kind: "continue" };
          }

          const totalSpeechSpanMs = windowEndMs - speechStartMs;
          if (silenceAccumMs >= silenceTargetMs || totalSpeechSpanMs >= MAX_UTTERANCE_MS) {
            const canReuseSingleClip =
              !wasInSpeechBeforeWindow &&
              typeof clip.effectiveStartMs === "number" &&
              speechStartMs >= clip.effectiveStartMs - 40 &&
              windowEndMs - windowStartMs <= 6_000;
            if (canReuseSingleClip) {
              return { kind: "transcribe-this-clip" };
            }
            const endTargetMs = Math.min(
              windowEndMs,
              Math.max(speechStartMs + 200, Math.ceil(lastVoiceEndMs + POST_ROLL_MS)),
            );
            return {
              kind: "transcribe-range",
              startMs: speechStartMs,
              endMs: endTargetMs,
            };
          }

          return { kind: "continue" };
        },
        () => {
          callbacks?.onInputEnergy?.(0);
          callbacks?.onSpeechEnd?.();
        },
      );

      if (signal.aborted) break;

      if (outcome.status === "budget-wait") {
        // 若插件重载前已在宿主留下接近上限的历史记录，静默等待最早记录过期后无缝续听
        await this.ports.sleep(BUDGET_RECOVERY_SLEEP_MS, signal);
        const refreshedNow = this.ports.now();
        if (!inSpeech) {
          cursorMs = Math.max(this.approvedFloorMs, refreshedNow - 40);
        }
        continue;
      }

      if (outcome.status === "reacquire") {
        await this.release();
        consumer = await this.ensureConsumer(signal);
        callbacks?.onListeningReady?.(consumer.route.source);
        cursorMs = Math.max(this.approvedFloorMs, this.ports.now());
        resetSpeechTracking();
        consecutiveRangeRetries = 0;
        continue;
      }

      if (outcome.status === "retry") {
        consecutiveRangeRetries += 1;
        // 遇到音频流 gap（如 USB HID 重握手）时旧租约 live 会置 false，连续 4 次即立即换新租约
        if (consecutiveRangeRetries >= 4) {
          await this.release();
          consumer = await this.ensureConsumer(signal);
          callbacks?.onListeningReady?.(consumer.route.source);
          resetSpeechTracking();
          consecutiveRangeRetries = 0;
        } else {
          await this.ports.sleep(60, signal);
        }
        const refreshedFloor = this.ports.now();
        if (!inSpeech) {
          this.approvedFloorMs = Math.max(this.approvedFloorMs, refreshedFloor - windowMs);
        }
        cursorMs = refreshedFloor;
        continue;
      }

      consecutiveRangeRetries = 0;
      cursorMs = windowEndMs;

      if (outcome.status === "transcribed-clip") {
        resetSpeechTracking();
        cursorMs = Math.max(windowEndMs, this.ports.now() - 40);
        if (isMeaningfulTranscript(outcome.transcript)) {
          this.lastActiveTurnAtMs = this.ports.now();
          return { text: outcome.transcript };
        }
        continue;
      }

      if (outcome.status === "transcribe-range") {
        callbacks?.onInputEnergy?.(0);
        callbacks?.onSpeechEnd?.();

        let rangeResult = await this.transcribeRange(
          consumer.consumerId,
          outcome.startMs,
          outcome.endMs,
          signal,
        );
        if (rangeResult.budgetWait && !signal.aborted) {
          await this.ports.sleep(BUDGET_RECOVERY_SLEEP_MS, signal);
          if (!signal.aborted) {
            rangeResult = await this.transcribeRange(
              consumer.consumerId,
              outcome.startMs,
              outcome.endMs,
              signal,
            );
          }
        }
        if (signal.aborted) break;

        resetSpeechTracking();

        if (rangeResult.needsReacquire) {
          await this.release();
          consumer = await this.ensureConsumer(signal);
          callbacks?.onListeningReady?.(consumer.route.source);
          cursorMs = Math.max(this.approvedFloorMs, this.ports.now());
          continue;
        }

        cursorMs = Math.max(windowEndMs, this.ports.now() - 40);
        if (isMeaningfulTranscript(rangeResult.transcript)) {
          this.lastActiveTurnAtMs = this.ports.now();
          return { text: rangeResult.transcript };
        }
      }
    }

    throw Object.assign(new Error("Listening stopped"), { code: "AUDIO_CANCELLED" });
  }

  async watchForBargeIn(
    signal: AbortSignal,
    onEnergy?: (energy: number) => void,
  ): Promise<number | null> {
    const windowMs =
      this.options.bargeInWindowMs ?? this.options.probeWindowMs ?? BARGE_IN_WINDOW_MS;
    let consumer: AudioConsumerReceipt;
    try {
      consumer = await this.ensureConsumer(signal);
    } catch {
      return null;
    }

    const isBoardMic =
      consumer.route.source === "board-usb-hid" || consumer.route.source === "board-ble";
    // 跳过 TTS 刚起音时的扬声器瞬态脉冲（约 180ms），防止外放起音自打断
    let cursorMs = Math.max(this.approvedFloorMs, this.ports.now() + BARGE_IN_ONSET_SKIP_MS);
    let voicedAccumMs = 0;
    let firstHitStartMs = 0;

    while (!signal.aborted) {
      const windowStartMs = Math.max(this.approvedFloorMs, cursorMs);
      const windowEndMs = windowStartMs + windowMs;
      let detectedStartMs: number | null = null;

      const outcome = await this.sampleAndInspectWindow(
        consumer.consumerId,
        windowStartMs,
        windowEndMs,
        signal,
        (_clip, pcmWindow) => {
          const threshold = isBoardMic
            ? Math.max(0.028, this.noiseFloor * 4.5)
            : Math.max(0.056, this.noiseFloor * 6.5);
          const minPeak = isBoardMic ? 0.095 : 0.16;
          const subframes = splitPcmIntoSubframes(pcmWindow, windowStartMs, windowEndMs);

          for (const sf of subframes) {
            const hit = sf.rms >= threshold && sf.peak >= minPeak;
            if (hit) {
              if (voicedAccumMs <= 0) {
                firstHitStartMs = Math.floor(sf.startMs);
              }
              voicedAccumMs += sf.durationMs;
              onEnergy?.(Math.min(1, sf.rms * 14));
              if (voicedAccumMs >= BARGE_IN_MIN_VOICED_MS) {
                detectedStartMs = firstHitStartMs;
                break;
              }
            } else {
              voicedAccumMs = 0;
            }
          }
          return { kind: "continue" };
        },
      );

      if (signal.aborted) return null;
      if (detectedStartMs !== null) {
        return detectedStartMs;
      }

      if (outcome.status === "budget-wait") {
        await this.ports.sleep(BUDGET_RECOVERY_SLEEP_MS, signal);
        cursorMs = Math.max(this.approvedFloorMs, this.ports.now());
        voicedAccumMs = 0;
        continue;
      }

      if (outcome.status === "reacquire") {
        await this.release();
        try {
          consumer = await this.ensureConsumer(signal);
        } catch {
          return null;
        }
        cursorMs = Math.max(this.approvedFloorMs, this.ports.now());
        voicedAccumMs = 0;
        continue;
      }

      if (outcome.status === "retry") {
        await this.ports.sleep(80, signal);
        cursorMs = this.ports.now();
        voicedAccumMs = 0;
        continue;
      }

      cursorMs = windowEndMs;
    }
    return null;
  }

  async release(): Promise<void> {
    const held = this.consumer;
    this.consumer = null;
    if (!held) return;
    await this.ctx.audioCapture
      .release({ requestId: this.ports.requestId(), consumerId: held.consumerId })
      .catch(() => undefined);
  }
}

/**
 * 备用通道：调用「语音输入法」插件公开的 `com.reai.voice/request-text@1` 服务。
 */
export class VoicePluginServiceSttPort implements SttPort {
  readonly id = "voice-plugin" as const;

  constructor(private readonly ctx: Pick<AppContext, "services">) {}

  async captureUtterance(
    signal: AbortSignal,
    callbacks?: SttCaptureCallbacks,
  ): Promise<{ text: string }> {
    callbacks?.onListeningReady?.("voice-service");
    while (!signal.aborted) {
      const requestId = `${Date.now()}:${crypto.randomUUID()}`;
      const onAbort = () => {
        void this.ctx.services
          .call("com.reai.voice/request-text@1", "cancel", { requestId })
          .catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const response = await this.ctx.services.call<{
          outcome?: string;
          text?: string;
        }>(
          "com.reai.voice/request-text@1",
          "request-text",
          { requestId },
          { signal },
        );
        const text = (response?.text ?? "").trim();
        if (isMeaningfulTranscript(text)) {
          return { text };
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }
    throw Object.assign(new Error("Voice service cancelled"), { code: "AUDIO_CANCELLED" });
  }

  async release(): Promise<void> {
    // 无常驻消费者资源
  }
}

export function createSttPort(
  ctx: Pick<AppContext, "audioCapture" | "audioClips" | "services">,
  settings: SttSettings,
  clockPorts?: SttClockPorts,
): SttPort {
  if (settings.provider === "voice-plugin") {
    return new VoicePluginServiceSttPort(ctx);
  }
  return new HostAudioClipsVadSttPort(ctx, clockPorts);
}
