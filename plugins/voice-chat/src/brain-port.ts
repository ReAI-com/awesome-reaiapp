import type {
  AgentBackendStatus,
  AgentConfig,
  AppContext,
  CloudGenerateMessage,
  CloudModelOption,
  CloudStreamEvent,
  LocalAgentEvent,
} from "@reai/app-sdk/v1";
import { sanitizeForSpeech } from "./spoken-text";
import { extractErrorCode } from "./stt-port";
import type {
  BrainPort,
  BrainSettings,
  BrainTurnCallbacks,
} from "./types";

export class RuntimeEventBus {
  private readonly cloudHandlers = new Set<(event: CloudStreamEvent) => void>();
  private readonly agentHandlers = new Set<(event: LocalAgentEvent) => void>();

  emitCloud(event: CloudStreamEvent): void {
    for (const handler of this.cloudHandlers) {
      handler(event);
    }
  }

  emitAgent(event: LocalAgentEvent): void {
    for (const handler of this.agentHandlers) {
      handler(event);
    }
  }

  onCloud(handler: (event: CloudStreamEvent) => void): () => void {
    this.cloudHandlers.add(handler);
    return () => {
      this.cloudHandlers.delete(handler);
    };
  }

  onAgent(handler: (event: LocalAgentEvent) => void): () => void {
    this.agentHandlers.add(handler);
    return () => {
      this.agentHandlers.delete(handler);
    };
  }
}

const MAX_HISTORY_MESSAGES = 16;

const VOICE_AGENT_READONLY_TOOLS: NonNullable<AgentConfig["tools"]> = [
  { ref: "web_search" },
  { ref: "web_fetch" },
  { ref: "device_status" },
  { ref: "app_environment" },
];

function buildEffectiveSystemPrompt(settings: BrainSettings): string {
  const base = settings.systemPrompt.trim();
  if (!settings.disableThinking) return base;
  const directDirective = "请直接给出最终口语回答，不要输出思考分析过程或客套铺垫。";
  return base.includes("不要输出思考") ? base : `${base}\n${directDirective}`;
}

/**
 * 通道 B：Host 外脑流式生成（`cloud.model.invoke@1` -> `ctx.aiApi.generateText({ stream: true })`）。
 * 具备极低首字延迟与原生流式增量推送，同时可作为 Agent 引擎未安装/未绑定时的无缝兜底。
 */
export class ExternalBrainPort implements BrainPort {
  readonly id = "external-brain" as const;
  private history: CloudGenerateMessage[] = [];
  private cachedModels: CloudModelOption[] | null = null;

  constructor(
    private readonly ctx: Pick<AppContext, "aiApi">,
    private readonly bus: RuntimeEventBus,
    private readonly getSettings: () => BrainSettings,
  ) {}

  private async resolveModelId(preferredTier: string): Promise<string> {
    if (!this.cachedModels) {
      const models = await this.ctx.aiApi.listModels();
      this.cachedModels = models.filter((item) => item.kind === "text");
    }
    const textModels = this.cachedModels;
    const exact = textModels.find((m) => m.id === preferredTier);
    if (exact) return exact.id;
    const def = textModels.find((m) => m.isDefault);
    if (def) return def.id;
    if (textModels[0]) return textModels[0].id;
    return preferredTier || "text-default";
  }

  async runTurn(
    userText: string,
    callbacks: BrainTurnCallbacks,
    signal: AbortSignal,
  ): Promise<{ text: string; channelLabel?: string }> {
    const settings = this.getSettings();
    const modelId = await this.resolveModelId(settings.externalBrainTier);
    if (signal.aborted) {
      throw Object.assign(new Error("Turn cancelled"), { code: "AI_CANCELLED" });
    }

    const messages: CloudGenerateMessage[] = [
      { role: "system", content: buildEffectiveSystemPrompt(settings) },
      ...(settings.agentMemory === "session" ? this.history : []),
      { role: "user", content: userText },
    ];

    const invocationId = `vc-ai-${crypto.randomUUID()}`;
    let streamedText = "";
    // 订阅先于受理回执。流事件、同步结果、取消和调用失败只结算一个 Promise。
    let unsubscribe: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    const rawReply = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (text: string) => {
        if (settled) return;
        settled = true;
        resolve(text);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      unsubscribe = this.bus.onCloud((event) => {
        if (settled || event.invocationId !== invocationId) return;
        if (event.type === "ai.stream.delta") {
          streamedText += event.text;
          callbacks.onDelta?.(event.text);
        } else if (event.type === "ai.stream.done") {
          finish(event.text);
        } else if (event.type === "ai.stream.error") {
          fail(Object.assign(new Error(event.message || event.code), {
            code: event.code || "AI_STREAM_ERROR",
          }));
        }
      });

      onAbort = () => {
        if (settled) return;
        fail(Object.assign(new Error("Generation aborted"), { code: "AI_CANCELLED" }));
        void this.ctx.aiApi.cancel(invocationId).catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void this.ctx.aiApi.generateText({
        invocationId,
        model: modelId,
        messages,
        stream: true,
        temperature: 0.7,
        maxOutputTokens: settings.disableThinking ? 260 : 340,
      }).then((response) => {
        if (!response.stream) finish(response.text);
      }, fail);
    }).finally(() => {
      unsubscribe?.();
      if (onAbort) signal.removeEventListener("abort", onAbort);
    });

    if (signal.aborted) {
      throw Object.assign(new Error("Turn cancelled"), { code: "AI_CANCELLED" });
    }
    if (rawReply.startsWith(streamedText) && rawReply.length > streamedText.length) {
      callbacks.onDelta?.(rawReply.slice(streamedText.length));
    }
    const finalSpoken = sanitizeForSpeech(rawReply);
    if (settings.agentMemory === "session" && finalSpoken) {
      this.history.push(
        { role: "user", content: userText },
        { role: "assistant", content: finalSpoken },
      );
      if (this.history.length > MAX_HISTORY_MESSAGES) {
        this.history.splice(0, this.history.length - MAX_HISTORY_MESSAGES);
      }
    }

    return { text: finalSpoken, channelLabel: `Cloud · ${modelId}` };
  }

  async resetSession(): Promise<void> {
    this.history = [];
  }
}

/**
 * 通道 A：Host 统一 Agent 服务（`agent.session@2`）。
 * 对齐 Host 单一统一 Agent 架构（`runtime: "auto"`），支持多轮会话记忆、只读/联网工具调用与精确 `SessionEvent::Message` 流式增量合并。
 */
export class AgentServiceBrainPort implements BrainPort {
  readonly id = "agent-service" as const;
  private sessionId: string | null = null;
  private sessionConfigKey = "";

  constructor(
    private readonly ctx: Pick<AppContext, "agent">,
    private readonly bus: RuntimeEventBus,
    private readonly getSettings: () => BrainSettings,
  ) {}

  private pickBackend(backends: AgentBackendStatus[]): AgentBackendStatus | null {
    const ready = backends.filter((b) => b.available && !b.downloadRequired);
    return ready.find((b) => b.backend === "pi") ?? ready[0] ?? null;
  }

  private async ensureSession(settings: BrainSettings, signal: AbortSignal): Promise<string> {
    const effectivePrompt = buildEffectiveSystemPrompt(settings);
    const configKey = JSON.stringify({
      memory: settings.agentMemory,
      tools: Boolean(settings.enableAgentTools),
      prompt: effectivePrompt,
    });
    if (this.sessionId && this.sessionConfigKey === configKey && settings.agentMemory === "session") {
      return this.sessionId;
    }
    if (this.sessionId) {
      await this.ctx.agent.deleteSession({ sessionId: this.sessionId }).catch(() => undefined);
      this.sessionId = null;
    }

    const { backends } = await this.ctx.agent.backends({ schemaVersion: 2 });
    const chosen = this.pickBackend(backends);
    if (!chosen) {
      const anyDownloadNeeded = backends.some((b) => b.downloadRequired);
      throw Object.assign(
        new Error(anyDownloadNeeded ? "Agent runtime needs authorization" : "No Agent runtime available"),
        { code: anyDownloadNeeded ? "AGENT_RUNTIME_DOWNLOAD_REQUIRED" : "AGENT_BACKEND_UNAVAILABLE" },
      );
    }

    const config: AgentConfig = {
      schemaVersion: 2,
      runtime: "auto",
      systemPrompt: effectivePrompt,
      tools: settings.enableAgentTools ? VOICE_AGENT_READONLY_TOOLS : [],
      workspace: { kind: "app-private" },
      memory: settings.agentMemory,
      mode: "chat",
      output: { format: "text" },
    };
    if (signal.aborted) {
      throw Object.assign(new Error("Agent turn aborted"), { code: "AGENT_CANCELLED" });
    }
    const created = await this.ctx.agent.createSession(config);
    if (signal.aborted) {
      await this.ctx.agent.deleteSession({ sessionId: created.sessionId }).catch(() => undefined);
      throw Object.assign(new Error("Agent turn aborted"), { code: "AGENT_CANCELLED" });
    }
    this.sessionId = created.sessionId;
    this.sessionConfigKey = configKey;
    return created.sessionId;
  }

  async runTurn(
    userText: string,
    callbacks: BrainTurnCallbacks,
    signal: AbortSignal,
  ): Promise<{ text: string; channelLabel?: string }> {
    const settings = this.getSettings();
    const sessionId = await this.ensureSession(settings, signal);
    if (signal.aborted) {
      throw Object.assign(new Error("Agent turn aborted"), { code: "AGENT_CANCELLED" });
    }

    type RawTurnEvent = {
      sessionId?: string;
      turnId?: string;
      sequence?: number;
      type?: string;
      text?: string;
      append?: boolean;
      toolName?: string;
      label?: string;
    };

    let turnRef: { sessionId: string; turnId: string } | null = null;
    const earlyEvents: RawTurnEvent[] = [];
    let highestSeq = 0;
    const streamedSegments: string[] = [];
    let toolReported = false;

    const consumeEvent = (ev: RawTurnEvent) => {
      if (signal.aborted || !turnRef || ev.sessionId !== turnRef.sessionId) return;
      if (ev.turnId && ev.turnId !== turnRef.turnId) return;
      if (typeof ev.sequence === "number") {
        if (ev.sequence <= highestSeq) return;
        highestSeq = ev.sequence;
      }

      if (ev.type === "wait.started") {
        callbacks.onWaitingUser?.(ev.label ?? "");
        return;
      }
      if (ev.type === "wait.ended") {
        callbacks.onWaitingUser?.(null);
        return;
      }
      if ((ev.type === "tool.start" || ev.type?.startsWith("tool.")) && !toolReported) {
        toolReported = true;
        callbacks.onToolStarted?.(ev.toolName ?? "tool");
      }

      // Host `SessionEvent::Message`：首段省略 append（undefined/false），续文为 `append: true`，每帧 text 均为增量
      if ((ev.type === "message" || ev.type === "delta") && typeof ev.text === "string" && ev.text.length > 0) {
        const isContinuation = ev.type === "delta" || ev.append === true;
        if (isContinuation && streamedSegments.length > 0) {
          streamedSegments[streamedSegments.length - 1] += ev.text;
          callbacks.onDelta?.(ev.text);
        } else if (streamedSegments.length > 0) {
          streamedSegments.push(ev.text);
          callbacks.onDelta?.(`\n${ev.text}`);
        } else {
          streamedSegments.push(ev.text);
          callbacks.onDelta?.(ev.text);
        }
      }
    };

    // 在 startTurn 之前即开始订阅，防止 IPC 返回微任务间隙的首批实时事件漏收
    const stopLive = this.bus.onAgent((event) => {
      const raw = event as unknown as RawTurnEvent;
      if (!turnRef) {
        if (raw.sessionId === sessionId) {
          earlyEvents.push(raw);
        }
        return;
      }
      consumeEvent(raw);
    });

    let accepted: Awaited<ReturnType<typeof this.ctx.agent.startTurn>>;
    try {
      accepted = await this.ctx.agent.startTurn({
        sessionId,
        idempotencyKey: `vc-turn-${crypto.randomUUID()}`,
        text: userText,
        taskPresentation: "caller",
      });
    } catch (startErr) {
      stopLive();
      throw startErr;
    }

    const activeTurnRef = { sessionId: accepted.sessionId, turnId: accepted.turnId };
    let signalCancellation!: () => void;
    const cancelled = new Promise<null>((resolve) => {
      signalCancellation = () => resolve(null);
    });
    const onAbort = () => {
      signalCancellation();
      void this.ctx.agent.cancel(activeTurnRef).catch(() => undefined);
    };
    if (signal.aborted) {
      stopLive();
      onAbort();
      throw Object.assign(new Error("Agent turn aborted"), { code: "AGENT_CANCELLED" });
    }
    signal.addEventListener("abort", onAbort, { once: true });
    turnRef = activeTurnRef;
    for (const buffered of earlyEvents) {
      consumeEvent(buffered);
    }
    earlyEvents.length = 0;

    // 轮询事件日志补偿，确保即使实时通知在受理前发出也能拿到流式文本增量
    let polling = true;
    let closed = false;
    const pollLoop = (async () => {
      while (polling && !signal.aborted) {
        try {
          const page = await this.ctx.agent.events({ ...activeTurnRef, afterSequence: highestSeq });
          if (closed || signal.aborted) break;
          for (const item of page.events) {
            consumeEvent(item);
          }
          if (page.status === "completed" || page.status === "failed" || page.status === "cancelled") {
            break;
          }
        } catch {
          // 忽略单次事件查询抖动，以 waitForTurn 终局为准
        }
        await new Promise((resolve) => setTimeout(resolve, 140));
      }
    })();

    try {
      // Host 可能仍在等工具或取消回执，用户打断后不应继续等待这些请求。
      const result = await Promise.race([this.ctx.agent.waitForTurn(activeTurnRef), cancelled]);
      polling = false;
      await Promise.race([pollLoop, cancelled]);

      if (!result || result.status === "cancelled" || signal.aborted) {
        throw Object.assign(new Error("Agent turn cancelled"), { code: "AGENT_CANCELLED" });
      }
      if (result.status === "failed") {
        throw Object.assign(
          new Error(result.failure?.message ?? "Agent turn failed"),
          { code: result.failure?.code ?? "AGENT_TURN_FAILED" },
        );
      }

      const assembledStream = streamedSegments.join("\n").trim();
      const contentText =
        result.content
          ?.filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
          .trim() ||
        (typeof result.text === "string" ? result.text.trim() : "") ||
        assembledStream;

      if (streamedSegments.length === 0 && contentText) {
        callbacks.onDelta?.(contentText);
      } else if (
        assembledStream &&
        contentText.startsWith(assembledStream) &&
        contentText.length > assembledStream.length
      ) {
        const remainder = contentText.slice(assembledStream.length);
        if (remainder) callbacks.onDelta?.(remainder);
      }

      const finalSpoken = sanitizeForSpeech(contentText);
      return { text: finalSpoken, channelLabel: "Agent" };
    } finally {
      closed = true;
      polling = false;
      callbacks.onWaitingUser?.(null);
      stopLive();
      signal.removeEventListener("abort", onAbort);
    }
  }

  async resetSession(): Promise<void> {
    const existing = this.sessionId;
    this.sessionId = null;
    this.sessionConfigKey = "";
    if (existing) {
      await this.ctx.agent.deleteSession({ sessionId: existing }).catch(() => undefined);
    }
  }
}

const FALLBACK_TO_EXTERNAL_CODES = new Set([
  "AGENT_RUNTIME_DOWNLOAD_REQUIRED",
  "AGENT_BACKEND_UNAVAILABLE",
  "AGENT_RUNTIME_BINDING_REQUIRED",
  "AGENT_RUNTIME_BINDING_MISMATCH",
  "AGENT_RUNTIME_PACKAGE_UNTRUSTED",
  "AGENT_RUNTIME_TARGET_UNSUPPORTED",
  "HOST_CAPABILITY_NOT_AVAILABLE",
]);

/**
 * 统一大脑路由器：
 * - 按用户在设置页选择的通道调用统一 Agent 服务或外脑流式网关；
 * - 当默认 `agent-service` 的受管引擎组件尚未授权绑定、但同账号 `cloud.model.invoke@1` 可用时，
 *   自动平滑切换到 `ExternalBrainPort`，确保首次打开即刻自然对话不中断。
 */
export class SmartBrainRouter implements BrainPort {
  private readonly agentPort: AgentServiceBrainPort;
  private readonly externalPort: ExternalBrainPort;

  constructor(
    ctx: Pick<AppContext, "agent" | "aiApi">,
    bus: RuntimeEventBus,
    private readonly getSettings: () => BrainSettings,
  ) {
    this.agentPort = new AgentServiceBrainPort(ctx, bus, getSettings);
    this.externalPort = new ExternalBrainPort(ctx, bus, getSettings);
  }

  get id() {
    return this.getSettings().mode;
  }

  async runTurn(
    userText: string,
    callbacks: BrainTurnCallbacks,
    signal: AbortSignal,
  ): Promise<{ text: string; channelLabel?: string }> {
    const mode = this.getSettings().mode;
    if (mode === "external-brain") {
      return this.externalPort.runTurn(userText, callbacks, signal);
    }
    // 仅运行组件不可用时兜底。明确的拒绝授权、已经开始输出或调用工具的回合不能自动重发。
    let started = false;
    const track: BrainTurnCallbacks = {
      onDelta(delta) {
        started = true;
        callbacks.onDelta?.(delta);
      },
      onToolStarted(name) {
        started = true;
        callbacks.onToolStarted?.(name);
      },
      onWaitingUser(label) {
        if (label !== null) started = true;
        callbacks.onWaitingUser?.(label);
      },
    };
    try {
      return await this.agentPort.runTurn(userText, track, signal);
    } catch (error) {
      const code = extractErrorCode(error);
      if (!started && !signal.aborted && FALLBACK_TO_EXTERNAL_CODES.has(code)) {
        await this.agentPort.resetSession().catch(() => undefined);
        return await this.externalPort.runTurn(userText, callbacks, signal);
      }
      throw error;
    }
  }

  async resetSession(): Promise<void> {
    await Promise.all([
      this.agentPort.resetSession(),
      this.externalPort.resetSession(),
    ]);
  }
}
