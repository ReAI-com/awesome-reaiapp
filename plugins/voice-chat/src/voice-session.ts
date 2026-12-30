import { ClauseStreamBuffer, sanitizeForSpeech } from "./spoken-text";
import { extractErrorCode } from "./stt-port";
import type {
  BrainPort,
  OrbState,
  SttPort,
  TtsPort,
  VoiceChatSettings,
  VoiceSessionSnapshot,
} from "./types";

const PERMISSION_CODES = new Set([
  "PLUGIN_PERMISSION_REQUIRED",
  "PLUGIN_PERMISSION_DENIED",
  "AUDIO_PERMISSION_REQUIRED",
  "AUDIO_PERMISSION_DENIED",
  "AI_PERMISSION_REQUIRED",
  "AI_PERMISSION_DENIED",
  "AGENT_SESSION_PERMISSION_REQUIRED",
  "AGENT_SESSION_PERMISSION_DENIED",
  "AGENT_SESSION_NOT_GRANTED",
]);

const RESOURCE_CODES = new Set([
  "AGENT_RUNTIME_DOWNLOAD_REQUIRED",
  "MANAGED_RESOURCE_REQUIRED",
]);

const CANCEL_CODES = new Set([
  "AUDIO_CANCELLED",
  "AI_CANCELLED",
  "AGENT_CANCELLED",
  "SERVICE_CANCELLED",
]);

const POST_TTS_TAIL_GUARD_MS = 220;
const SPEAKER_ECHO_WINDOW_MS = 2_600;

function compactForEchoComparison(text: string): string {
  return text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

/**
 * 判断刚刚结束 TTS 外放后短时间内收到的转写是否只是扬声器尾音回声（防止机器自问自答）。
 */
export function isLikelySpeakerEcho(
  userTranscript: string,
  lastAssistantReply: string,
  elapsedSinceTtsEndMs: number,
): boolean {
  if (elapsedSinceTtsEndMs < 0 || elapsedSinceTtsEndMs > SPEAKER_ECHO_WINDOW_MS) {
    return false;
  }
  const userCompact = compactForEchoComparison(userTranscript);
  const assistantCompact = compactForEchoComparison(lastAssistantReply);
  if (userCompact.length < 4 || assistantCompact.length < 4) {
    return false;
  }
  return assistantCompact.includes(userCompact);
}

export interface VoiceSessionDeps {
  getSettings(): VoiceChatSettings;
  getSttPort(): SttPort;
  brainPort: BrainPort;
  ttsPort: TtsPort;
  onEnergy?(energy: number | null): void;
  bootDurationMs?: number;
  now?(): number;
}

/**
 * 全双工免手触语音对话会话协调器：
 * 1. 打开界面即自动唤醒并进入连续倾听（无需点击圆环才能说话/结束发言）；
 * 2. 语音 -> 本地 SenseVoice 文本 -> Agent/外脑流式推理 -> 分句并发语音合成 -> 自动回到倾听；
 * 3. 支持 AI 说话时直接开口打断（Voice Barge-in）或轻触圆环打断，并内置扬声器尾音隔离与回声过滤。
 */
export class VoiceConversationSession {
  private snapshot: VoiceSessionSnapshot = {
    orbState: "idle",
    paused: false,
    hearingSpeech: false,
    transcribing: false,
    waitingUserLabel: null,
    subtitleText: "",
    subtitleRole: null,
    statusCode: null,
    statusDetail: null,
    permissionBlocked: false,
    managedResourceBlocked: false,
    activeBrainLabel: null,
    audioRouteSource: null,
    turnCount: 0,
  };

  private readonly listeners = new Set<(snap: VoiceSessionSnapshot) => void>();
  private loopAbort: AbortController | null = null;
  private turnAbort: AbortController | null = null;
  private loopRunning = false;
  private pendingRelease: Promise<void> | null = null;
  private resetGeneration = 0;
  private disposed = false;
  private bootedOnce = false;
  private carryOverSpeechStartMs: number | undefined;
  private manualInterruptRequested = false;
  private lastAssistantSpokenText = "";
  private lastTtsEndedAtMs = -Infinity;

  constructor(private readonly deps: VoiceSessionDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  get state(): VoiceSessionSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snap: VoiceSessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private patch(next: Partial<VoiceSessionSnapshot>): void {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }

  private setOrb(orbState: OrbState, extra: Partial<VoiceSessionSnapshot> = {}): void {
    if (orbState !== "listening" && orbState !== "speaking") {
      this.deps.onEnergy?.(null);
    }
    this.patch({ orbState, ...extra });
  }

  /** 启动免手触连续对话循环（幂等）。 */
  startHandsFree(): void {
    if (this.disposed) return;
    this.patch({
      paused: false,
      waitingUserLabel: null,
      statusCode: null,
      statusDetail: null,
      permissionBlocked: false,
      managedResourceBlocked: false,
    });
    if (this.loopRunning) return;
    void this.runContinuousLoop();
  }

  private stopCaptureAndTurn(): void {
    this.resetGeneration++;
    this.carryOverSpeechStartMs = undefined;
    this.manualInterruptRequested = false;
    this.turnAbort?.abort();
    this.loopAbort?.abort();
    this.deps.ttsPort.stop();
    this.deps.onEnergy?.(null);
    if (!this.pendingRelease) {
      this.pendingRelease = this.deps.getSttPort().release().catch(() => undefined).finally(() => {
        this.pendingRelease = null;
      });
    }
  }

  /** 暂停连续收音与当前播报，进入静默待机态。 */
  pause(): void {
    if (this.disposed) return;
    this.stopCaptureAndTurn();
    this.patch({
      orbState: "idle",
      paused: true,
      hearingSpeech: false,
      transcribing: false,
      waitingUserLabel: null,
    });
  }

  /** 切换暂停 / 继续免手触对话。 */
  togglePause(): void {
    if (this.snapshot.paused || this.snapshot.orbState === "idle") {
      this.startHandsFree();
    } else {
      this.pause();
    }
  }

  /**
   * 轻触圆环或触发快捷键时的自然行为：
   * - 若当前已暂停或被权限拦下：恢复免手触连续对话；
   * - 若 AI 正在思考或说话：立即打断当前回合，无缝回到连续倾听；
   * - 若正在倾听：轻触即刻安静暂停（无需点击来“结束一句话”，停顿即自动发送）。
   */
  interactWithOrb(): void {
    if (this.disposed) return;
    if (this.snapshot.paused || this.snapshot.orbState === "idle") {
      this.startHandsFree();
      return;
    }
    if (this.snapshot.orbState === "speaking" || this.snapshot.orbState === "thinking") {
      this.interruptCurrentTurn();
      return;
    }
    this.pause();
  }

  /** 立即打断当前思考或语音播报并回到倾听态。 */
  interruptCurrentTurn(bargeInSpeechStartMs?: number): void {
    if (this.disposed) return;
    this.carryOverSpeechStartMs = bargeInSpeechStartMs;
    this.manualInterruptRequested = true;
    this.deps.ttsPort.stop();
    this.deps.onEnergy?.(null);
    this.turnAbort?.abort();
  }

  /** 开启新一轮对话：清空上下文记忆并继续免手触倾听。 */
  async resetConversation(): Promise<void> {
    if (this.disposed) return;
    this.pause();
    const generation = this.resetGeneration;
    this.lastAssistantSpokenText = "";
    this.lastTtsEndedAtMs = -Infinity;
    this.patch({
      activeBrainLabel: null,
      waitingUserLabel: null,
      subtitleText: "",
      subtitleRole: null,
      statusCode: null,
      statusDetail: null,
      turnCount: 0,
    });
    await this.deps.brainPort.resetSession().catch(() => undefined);
    if (this.resetGeneration === generation && this.snapshot.paused) {
      this.startHandsFree();
    }
  }

  private async runContinuousLoop(): Promise<void> {
    if (this.loopRunning || this.disposed) return;
    this.loopRunning = true;
    const loopController = new AbortController();
    this.loopAbort = loopController;

    try {
      if (this.pendingRelease) await this.pendingRelease;
      if (loopController.signal.aborted) return;
      if (!this.bootedOnce) {
        this.bootedOnce = true;
        this.setOrb("connecting", { hearingSpeech: false, transcribing: false });
        const bootMs = this.deps.bootDurationMs ?? 520;
        if (bootMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, bootMs);
            loopController.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
        }
      }

      while (!this.disposed && !this.snapshot.paused && !loopController.signal.aborted) {
        this.manualInterruptRequested = false;
        const sttPort = this.deps.getSttPort();
        const resumeStartMs = this.carryOverSpeechStartMs;
        this.carryOverSpeechStartMs = undefined;
        const notBeforeMs =
          resumeStartMs === undefined && Number.isFinite(this.lastTtsEndedAtMs)
            ? this.lastTtsEndedAtMs + POST_TTS_TAIL_GUARD_MS
            : undefined;

        this.setOrb("listening", {
          hearingSpeech: resumeStartMs !== undefined,
          transcribing: false,
          waitingUserLabel: null,
          statusCode: null,
          statusDetail: null,
        });

        let userText = "";
        try {
          const captured = await sttPort.captureUtterance(
            loopController.signal,
            {
              onListeningReady: (routeSource) => {
                if (loopController.signal.aborted) return;
                this.patch({ audioRouteSource: routeSource });
              },
              onInputEnergy: (energy) => {
                if (loopController.signal.aborted) return;
                if (this.snapshot.orbState === "listening") {
                  this.deps.onEnergy?.(energy);
                }
              },
              onSpeechStart: () => {
                if (loopController.signal.aborted) return;
                this.patch({ hearingSpeech: true, transcribing: false });
              },
              onSpeechEnd: () => {
                if (loopController.signal.aborted) return;
                this.deps.onEnergy?.(0);
                this.patch({ hearingSpeech: false, transcribing: true });
              },
            },
            resumeStartMs,
            notBeforeMs,
          );
          userText = captured.text.trim();
        } catch (error) {
          if (loopController.signal.aborted || this.snapshot.paused || this.disposed) break;
          const code = extractErrorCode(error);
          if (CANCEL_CODES.has(code)) continue;
          this.handleBlockingError(code, error);
          break;
        }

        if (!userText || loopController.signal.aborted || this.snapshot.paused || this.disposed) {
          continue;
        }

        // 抑制非插话场景下的扬声器房间残响自回声，防止把刚播报完的 AI 原话误当作用户提问
        if (
          resumeStartMs === undefined &&
          isLikelySpeakerEcho(userText, this.lastAssistantSpokenText, this.now() - this.lastTtsEndedAtMs)
        ) {
          continue;
        }

        // 阶段 ② 完成 -> 展示用户识别文本并立即切入阶段 ③ 思考丝带
        this.setOrb("thinking", {
          hearingSpeech: false,
          transcribing: false,
          waitingUserLabel: null,
          subtitleText: userText,
          subtitleRole: "user",
        });

        await this.executeBrainAndTtsTurn(userText, loopController.signal);
        if (loopController.signal.aborted || this.snapshot.paused || this.disposed) break;

        // 若用户在设置中关闭了「多轮自动续听」且并非插话打断，则在一轮结束后安静待机
        if (
          !this.deps.getSettings().experience.autoContinueListening &&
          !this.manualInterruptRequested &&
          this.carryOverSpeechStartMs === undefined
        ) {
          this.pause();
          break;
        }
      }
    } finally {
      if (this.loopAbort === loopController) {
        this.loopAbort = null;
      }
      this.loopRunning = false;
      // 暂停与继续可能发生在同一个事件周期，必须等旧循环退出后再取得下一份租约。
      if (loopController.signal.aborted && !this.disposed && !this.snapshot.paused) {
        void this.runContinuousLoop();
      }
    }
  }

  private async executeBrainAndTtsTurn(userText: string, parentSignal: AbortSignal): Promise<void> {
    const turnController = new AbortController();
    this.turnAbort = turnController;
    const onParentAbort = () => turnController.abort();
    parentSignal.addEventListener("abort", onParentAbort, { once: true });

    const settings = this.deps.getSettings();
    const clauseBuffer = new ClauseStreamBuffer();
    const speechQueue: string[] = [];
    let brainFinished = false;
    let wakeSpeaker: (() => void) | null = null;
    let liveReplyPreview = "";
    let spokeAnyClause = false;
    let fillerTimer: ReturnType<typeof setTimeout> | null = null;

    const enqueueClause = (clause: string) => {
      if (!clause || turnController.signal.aborted) return;
      speechQueue.push(clause);
      wakeSpeaker?.();
      wakeSpeaker = null;
    };

    // 并发语音合成消费协程：首个短句一就绪立即进入 speaking 并发声，同时监听用户开口插话
    const speakerWorker = (async () => {
      let bargeInWatcherStarted = false;
      let bargeInDone: Promise<void> = Promise.resolve();
      const bargeInAbort = new AbortController();
      turnController.signal.addEventListener("abort", () => bargeInAbort.abort(), { once: true });

      const ensureBargeInWatch = () => {
        if (bargeInWatcherStarted || !settings.experience.bargeInEnabled) return;
        const sttPort = this.deps.getSttPort();
        if (!sttPort.watchForBargeIn) return;
        bargeInWatcherStarted = true;
        bargeInDone = sttPort
          .watchForBargeIn(bargeInAbort.signal, (energy) => {
            if (energy > 0.2) this.deps.onEnergy?.(energy);
          })
          .then((speechStartMs) => {
            if (speechStartMs !== null && !turnController.signal.aborted && !bargeInAbort.signal.aborted) {
              this.interruptCurrentTurn(speechStartMs);
            }
          })
          .catch(() => undefined);
      };

      try {
        while (!turnController.signal.aborted) {
          const nextClause = speechQueue.shift();
          if (nextClause !== undefined) {
            spokeAnyClause = true;
            if (this.snapshot.orbState !== "speaking") {
              this.setOrb("speaking", {
                waitingUserLabel: null,
                subtitleText: sanitizeForSpeech(liveReplyPreview) || nextClause,
                subtitleRole: "assistant",
              });
            }
            ensureBargeInWatch();
            await this.deps.ttsPort.speak(
              nextClause,
              (energy) => {
                if (this.snapshot.orbState === "speaking" && !turnController.signal.aborted) {
                  this.deps.onEnergy?.(energy);
                }
              },
              turnController.signal,
            );
            continue;
          }
          if (brainFinished) break;
          await new Promise<void>((resolve) => {
            const resolveOnAbort = () => resolve();
            wakeSpeaker = () => {
              turnController.signal.removeEventListener("abort", resolveOnAbort);
              resolve();
            };
            turnController.signal.addEventListener("abort", resolveOnAbort, { once: true });
          });
        }
      } finally {
        bargeInAbort.abort();
        await bargeInDone;
        this.deps.onEnergy?.(null);
      }
    })().catch((error) => {
      if (!turnController.signal.aborted) this.handleBlockingError(extractErrorCode(error), error);
    });

    try {
      const turnOutcome = await this.deps.brainPort.runTurn(
        userText,
        {
          onWaitingUser: (label) => {
            if (!turnController.signal.aborted) {
              this.patch({ waitingUserLabel: label });
            }
          },
          onToolStarted: () => {
            if (turnController.signal.aborted || !settings.brain.fillerOnToolCall || fillerTimer !== null) return;
            fillerTimer = setTimeout(() => {
              if (!turnController.signal.aborted && speechQueue.length === 0 && !liveReplyPreview) {
                enqueueClause("稍等，我帮你看一下。");
              }
            }, 850);
          },
          onDelta: (delta) => {
            if (turnController.signal.aborted) return;
            if (fillerTimer !== null) {
              clearTimeout(fillerTimer);
              fillerTimer = null;
            }
            liveReplyPreview += delta;
            const cleanedPreview = sanitizeForSpeech(liveReplyPreview);
            if (cleanedPreview) {
              this.patch({
                waitingUserLabel: null,
                subtitleText: cleanedPreview,
                subtitleRole: "assistant",
              });
            }
            const clauses = clauseBuffer.pushDelta(delta, settings.tts.clauseStreaming);
            for (const c of clauses) {
              enqueueClause(c);
            }
          },
        },
        turnController.signal,
      );
      if (turnController.signal.aborted) return;

      if (fillerTimer !== null) {
        clearTimeout(fillerTimer);
        fillerTimer = null;
      }

      // 若底层一次性返回完整文本且未推流增量，补齐剩余句子送入 TTS
      if (!liveReplyPreview && turnOutcome.text) {
        liveReplyPreview = turnOutcome.text;
        const clauses = clauseBuffer.pushDelta(turnOutcome.text, settings.tts.clauseStreaming);
        for (const c of clauses) {
          enqueueClause(c);
        }
      }
      for (const tail of clauseBuffer.flush()) {
        enqueueClause(tail);
      }

      if (turnOutcome.text) {
        this.lastAssistantSpokenText = turnOutcome.text;
        this.patch({
          waitingUserLabel: null,
          subtitleText: turnOutcome.text,
          subtitleRole: "assistant",
          activeBrainLabel: turnOutcome.channelLabel ?? this.snapshot.activeBrainLabel,
          turnCount: this.snapshot.turnCount + 1,
        });
      }
    } catch (error) {
      const code = extractErrorCode(error);
      if (!turnController.signal.aborted && !CANCEL_CODES.has(code)) {
        this.handleBlockingError(code, error);
      }
    } finally {
      if (fillerTimer !== null) {
        clearTimeout(fillerTimer);
      }
      brainFinished = true;
      (wakeSpeaker as (() => void) | null)?.();
      await speakerWorker;
      if (spokeAnyClause && this.carryOverSpeechStartMs === undefined) {
        this.lastTtsEndedAtMs = this.now();
      }
      parentSignal.removeEventListener("abort", onParentAbort);
      if (this.turnAbort === turnController) {
        this.turnAbort = null;
      }
    }
  }

  private handleBlockingError(code: string, error: unknown): void {
    this.stopCaptureAndTurn();
    const detail =
      (error as { userMessage?: unknown } | null)?.userMessage ??
      (error instanceof Error ? error.message : String(error));

    this.patch({
      orbState: "idle",
      paused: true,
      hearingSpeech: false,
      transcribing: false,
      waitingUserLabel: null,
      statusCode: code,
      statusDetail: String(detail),
      permissionBlocked: PERMISSION_CODES.has(code),
      managedResourceBlocked: RESOURCE_CODES.has(code),
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopCaptureAndTurn();
    this.listeners.clear();
  }
}
