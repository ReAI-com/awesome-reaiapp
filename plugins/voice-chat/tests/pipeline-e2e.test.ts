import { expect, test } from "bun:test";
import type { AgentConfig, AppContext } from "@reai/app-sdk/v1";
import {
  AgentServiceBrainPort,
  ExternalBrainPort,
  RuntimeEventBus,
  SmartBrainRouter,
} from "../src/brain-port";
import { DEFAULT_VOICE_CHAT_SETTINGS } from "../src/preferences-store";
import {
  ClauseStreamBuffer,
  isMeaningfulTranscript,
  sanitizeForSpeech,
} from "../src/spoken-text";
import {
  computePcmRmsAndPeak,
  HostAudioClipsVadSttPort,
} from "../src/stt-port";
import { clipUtf8Bytes, SmartTtsRouter, WainaoGatewayTtsPort } from "../src/tts-port";
import type { BrainPort, SttPort, TtsPort, TtsSettings, VoiceSessionSnapshot } from "../src/types";
import {
  isLikelySpeakerEcho,
  VoiceConversationSession,
} from "../src/voice-session";

function encodeF32PcmBase64(samples: number[]): { base64: string; sizeBytes: number } {
  const f32 = new Float32Array(samples);
  const bytes = new Uint8Array(f32.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return { base64: btoa(binary), sizeBytes: bytes.byteLength };
}

test("口语净化与标点流式切分：去除 Markdown 并在首个短句逗号处提前送入 TTS", () => {
  expect(sanitizeForSpeech("**你好**，我是 `Samantha`！\n- 第一条\n- 第二条")).toBe(
    "你好，我是 Samantha！ 第一条，第二条",
  );
  expect(isMeaningfulTranscript("。。。")).toBe(false);
  expect(isMeaningfulTranscript("今天天气怎么样")).toBe(true);

  const buffer = new ClauseStreamBuffer();
  // 首句满 4 字遇到逗号立即吐出，显著降低首声延迟
  expect(buffer.pushDelta("下午好呀，", true)).toEqual(["下午好呀，"]);
  // 后续句子按句末标点或自然长度切分
  expect(buffer.pushDelta("今天阳光很舒服，", true)).toEqual([]);
  expect(buffer.pushDelta("你想聊点什么呢？", true)).toEqual([
    "今天阳光很舒服，你想聊点什么呢？",
  ]);
  expect(buffer.flush()).toEqual([]);
});

test("阶段 ①→②：HostAudioClipsVadSttPort 支持 USB HID 瞬时掉租约 (AUDIO_SOURCE_UNAVAILABLE) 自动自愈并完成本机 SenseVoice 转写", async () => {
  const sampleVal = 0.12;
  const silentFrame = encodeF32PcmBase64(new Array(128).fill(0.001));
  const speechFrame = encodeF32PcmBase64(new Array(128).fill(sampleVal));
  const sampleStats = computePcmRmsAndPeak(new Float32Array([0.1, -0.2]));
  expect(sampleStats.peak).toBeCloseTo(0.2, 5);
  expect(sampleStats.rms).toBeCloseTo(Math.sqrt((0.01 + 0.04) / 2), 5);

  const windowFrames = [
    silentFrame,
    speechFrame,
    speechFrame,
    silentFrame,
    silentFrame,
    silentFrame,
  ];
  let windowIndex = 0;
  let acquireCount = 0;
  let simulateLeaseDropOnce = true;
  const releasedClips: string[] = [];
  let consumerReleasedCount = 0;
  let clockNow = 10_000;

  const mockCtx = {
    audioCapture: {
      acquire: async () => {
        acquireCount += 1;
        // 模拟第 2 次 acquire 遇到 USB HID 仍在重握手 (route.source === "unavailable")，第 3 次恢复为 board-usb-hid
        if (acquireCount === 2) {
          return {
            consumerId: "consumer-unavailable",
            owner: { appId: "com.reai.voice-chat", accountGeneration: "acc-1" },
            route: {
              policy: { kind: "board-first" as const },
              source: "unavailable" as const,
              epoch: "ep-gap",
              gap: true,
              permission: "granted" as const,
            },
          };
        }
        return {
          consumerId: `consumer-${acquireCount}`,
          owner: { appId: "com.reai.voice-chat", accountGeneration: "acc-1" },
          route: {
            policy: { kind: "board-first" as const },
            source: "board-usb-hid" as const,
            epoch: `ep-${acquireCount}`,
            gap: false,
            permission: "granted" as const,
          },
        };
      },
      status: async () => {
        throw new Error("not used");
      },
      release: async () => {
        consumerReleasedCount += 1;
      },
    },
    audioClips: {
      start: async ({ startMs }: { startMs: number }) => {
        // 模拟真机日志中 USB HID 发生 stream_lease_lost 导致 AUDIO_SOURCE_UNAVAILABLE
        if (simulateLeaseDropOnce) {
          simulateLeaseDropOnce = false;
          throw Object.assign(new Error("USB HID stream_lease_lost"), {
            code: "AUDIO_SOURCE_UNAVAILABLE",
          });
        }
        return {
          rangeId: `range-${startMs}`,
          startMs,
        };
      },
      finish: async ({ rangeId, endMs }: { rangeId: string; endMs: number }) => {
        const isFullUtterance = endMs - Number(rangeId.replace("range-", "")) > 400;
        const frame = isFullUtterance
          ? speechFrame
          : (windowFrames[Math.min(windowIndex++, windowFrames.length - 1)] ?? silentFrame);
        return {
          clipId: isFullUtterance ? "clip-utterance" : `clip-probe-${windowIndex}`,
          sampleRateHz: 16_000 as const,
          channels: 1 as const,
          encoding: "f32le" as const,
          durationMs: 240,
          sizeBytes: frame.sizeBytes,
          gap: false,
        };
      },
      cancel: async () => undefined,
      read: async ({ clipId }: { clipId: string }) => {
        const idx = Number(clipId.replace("clip-probe-", "")) - 1;
        const frame = windowFrames[Math.max(0, Math.min(idx, windowFrames.length - 1))] ?? silentFrame;
        return {
          bodyBase64: frame.base64,
          nextOffset: frame.sizeBytes,
          eof: true,
        };
      },
      transcribe: async ({ clipId }: { clipId: string }) => {
        expect(clipId).toBe("clip-utterance");
        return {
          jobId: "job-1",
          state: "running" as const,
          engine: "sensevoice-int8" as const,
        };
      },
      transcriptionStatus: async () => ({
        jobId: "job-1",
        state: "complete" as const,
        engine: "sensevoice-int8" as const,
        transcript: "嗨，帮我聊聊电影她的设计。",
      }),
      release: async ({ clipId }: { clipId: string }) => {
        releasedClips.push(clipId);
      },
    },
  } as unknown as Pick<AppContext, "audioCapture" | "audioClips">;

  const stt = new HostAudioClipsVadSttPort(
    mockCtx,
    {
      now: () => clockNow,
      sleep: async (ms) => {
        clockNow += ms;
      },
      requestId: () => "req-test",
    },
    {
      probeWindowMs: 240,
      silenceEndMs: 680,
      initialWarmupMs: 0,
      sourceRecoveryRetryMs: 480,
      sourceRecoveryMaxAttempts: 6,
    },
  );

  let speechStarted = false;
  let speechEnded = false;
  const routes: string[] = [];
  const controller = new AbortController();
  const captured = await stt.captureUtterance(controller.signal, {
    onListeningReady: (src) => routes.push(src),
    onSpeechStart: () => {
      speechStarted = true;
    },
    onSpeechEnd: () => {
      speechEnded = true;
    },
  });

  // 经历了 consumer-1 掉线 -> consumer-2 unavailable 重试 -> consumer-3 恢复完成收音识别
  expect(acquireCount).toBe(3);
  expect(routes).toEqual(["board-usb-hid", "board-usb-hid"]);
  expect(speechStarted).toBe(true);
  expect(speechEnded).toBe(true);
  expect(captured.text).toBe("嗨，帮我聊聊电影她的设计。");
  expect(releasedClips).toContain("clip-utterance");

  await stt.release();
  expect(consumerReleasedCount).toBeGreaterThanOrEqual(3);
});

test("阶段 ③→④：SmartBrainRouter 对齐统一 Agent (runtime: auto)、只读工具、SessionEvent::Message 多段流式与外脑无缝回退", async () => {
  const bus = new RuntimeEventBus();
  let agentShouldRequireDownload = false;
  let capturedSessionConfig: AgentConfig | undefined;

  const mockCtx = {
    agent: {
      backends: async () => ({
        backends: [
          {
            backend: "pi" as const,
            available: !agentShouldRequireDownload,
            downloadRequired: agentShouldRequireDownload,
            detail: "ok",
          },
        ],
      }),
      createSession: async (cfg: AgentConfig) => {
        capturedSessionConfig = cfg;
        return { sessionId: "sess-pi-1", backend: "pi" as const };
      },
      startTurn: async ({ sessionId }: { sessionId: string }) => {
        queueMicrotask(() => {
          // 模拟真实 Host envelope.rs 的多段 SessionEvent::Message（调工具前一段 + 调工具后一段带 append: true 续流）
          bus.emitAgent({
            type: "message",
            sessionId,
            turnId: "turn-1",
            sequence: 1,
            text: "我先确认一下状态，",
          });
          bus.emitAgent({
            type: "tool.start",
            sessionId,
            turnId: "turn-1",
            sequence: 2,
            toolName: "device_status",
          });
          bus.emitAgent({
            type: "message",
            sessionId,
            turnId: "turn-1",
            sequence: 3,
            text: "你的键盘连接很稳，",
          });
          bus.emitAgent({
            type: "message",
            sessionId,
            turnId: "turn-1",
            sequence: 4,
            append: true,
            text: "我们可以直接畅聊。",
          });
        });
        return {
          schemaVersion: 2 as const,
          runtime: "pi" as const,
          sessionId,
          turnId: "turn-1",
          status: "running" as const,
          expired: false,
          result: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      },
      events: async () => ({
        schemaVersion: 2 as const,
        runtime: "pi" as const,
        sessionId: "sess-pi-1",
        turnId: "turn-1",
        status: "completed" as const,
        expired: false,
        result: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        events: [],
        gap: false,
        nextSequence: 5,
      }),
      waitForTurn: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return {
          schemaVersion: 2 as const,
          runtime: "pi" as const,
          channel: "external-brain" as const,
          sessionId: "sess-pi-1",
          turnId: "turn-1",
          status: "completed" as const,
          content: [
            {
              type: "text" as const,
              text: "我先确认一下状态，\n你的键盘连接很稳，我们可以直接畅聊。",
            },
          ],
          text: "我先确认一下状态，\n你的键盘连接很稳，我们可以直接畅聊。",
          usage: null,
          toolAttempts: [],
          failure: null,
        };
      },
      cancel: async () => ({ cancelled: true }),
      deleteSession: async () => ({ deleted: true }),
    },
    aiApi: {
      listModels: async () => [
        { id: "text-default", label: "极速对话", kind: "text" as const, isDefault: true },
      ],
      generateText: async ({ invocationId }: { invocationId: string }) => {
        queueMicrotask(() => {
          bus.emitCloud({
            type: "ai.stream.delta",
            invocationId,
            sequence: 1,
            text: "我在呢，",
          });
          bus.emitCloud({
            type: "ai.stream.delta",
            invocationId,
            sequence: 2,
            text: "我们直接开始聊吧。",
          });
          bus.emitCloud({
            type: "ai.stream.done",
            invocationId,
            sequence: 3,
            text: "我在呢，我们直接开始聊吧。",
          });
        });
        return { invocationId, model: "text-default", text: "", stream: true as const };
      },
      cancel: async () => ({ cancelled: true, upstreamStopped: true }),
      transcribe: async () => ({ invocationId: "noop", text: "" }),
    },
  } as unknown as Pick<AppContext, "agent" | "aiApi">;

  const router = new SmartBrainRouter(mockCtx, bus, () => DEFAULT_VOICE_CHAT_SETTINGS.brain);

  const agentDeltas: string[] = [];
  const startedTools: string[] = [];
  const res1 = await router.runTurn(
    "看看我的键盘状态",
    {
      onDelta: (d) => agentDeltas.push(d),
      onToolStarted: (t) => startedTools.push(t),
    },
    new AbortController().signal,
  );

  expect(capturedSessionConfig?.runtime).toBe("auto");
  expect(capturedSessionConfig?.mode).toBe("chat");
  expect(capturedSessionConfig?.tools?.map((t) => t.ref)).toEqual([
    "web_search",
    "web_fetch",
    "device_status",
    "app_environment",
  ]);
  expect(startedTools).toEqual(["device_status"]);
  expect(res1.channelLabel).toBe("Agent");
  expect(agentDeltas.join("")).toBe(
    "我先确认一下状态，\n你的键盘连接很稳，我们可以直接畅聊。",
  );
  expect(res1.text).toBe("我先确认一下状态， 你的键盘连接很稳，我们可以直接畅聊。");

  // 当 Agent 组件尚未下载授权时，自动无缝回退到 ExternalBrainPort
  agentShouldRequireDownload = true;
  await router.resetSession();
  const extDeltas: string[] = [];
  const res2 = await router.runTurn(
    "你在听吗",
    { onDelta: (d) => extDeltas.push(d) },
    new AbortController().signal,
  );
  expect(res2.channelLabel).toBe("Cloud · text-default");
  expect(res2.text).toBe("我在呢，我们直接开始聊吧。");
  expect(extDeltas).toEqual(["我在呢，", "我们直接开始聊吧。"]);

  expect(new AgentServiceBrainPort(mockCtx, bus, () => DEFAULT_VOICE_CHAT_SETTINGS.brain).id).toBe(
    "agent-service",
  );
  expect(new ExternalBrainPort(mockCtx, bus, () => DEFAULT_VOICE_CHAT_SETTINGS.brain).id).toBe(
    "external-brain",
  );
});

test("阶段 ①→②→③→④→⑤ 全双工闭环：连续倾听、首句流式发声、扬声器自回声过滤与开口插话打断 (Barge-in)", async () => {
  expect(isLikelySpeakerEcho("很高兴和你自然聊天。", "你好呀，很高兴和你自然聊天。", 600)).toBe(
    true,
  );
  expect(isLikelySpeakerEcho("今天天气怎么样？", "你好呀，很高兴和你自然聊天。", 600)).toBe(
    false,
  );
  expect(isLikelySpeakerEcho("很高兴和你自然聊天。", "你好呀，很高兴和你自然聊天。", 4000)).toBe(
    false,
  );

  const spokenClauses: string[] = [];
  const brainInputs: string[] = [];
  const stateHistory: string[] = [];
  let sttTurn = 0;
  let triggerVoiceBargeInOnThirdCapture = true;

  const mockStt: SttPort = {
    id: "host-sensevoice",
    async captureUtterance(signal, callbacks) {
      callbacks?.onListeningReady?.("board-usb-hid");
      sttTurn += 1;
      if (sttTurn === 1) {
        callbacks?.onSpeechStart?.(1000);
        callbacks?.onInputEnergy?.(0.62);
        callbacks?.onSpeechEnd?.();
        return { text: "第一句问候" };
      }
      if (sttTurn === 2) {
        // 模拟外放刚刚结束 300ms 内的房间扬声器回声（重复了上一轮 AI 刚说的后半句），应被自动丢弃不触发 AI 回合！
        return { text: "很高兴和你自然聊天。" };
      }
      if (sttTurn === 3) {
        callbacks?.onSpeechStart?.(2000);
        callbacks?.onSpeechEnd?.();
        return { text: "测试插话打断" };
      }
      if (sttTurn === 4) {
        return { text: "插话后的新问题" };
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw Object.assign(new Error("stopped"), { code: "AUDIO_CANCELLED" });
    },
    async watchForBargeIn(signal) {
      if (sttTurn === 3 && triggerVoiceBargeInOnThirdCapture) {
        triggerVoiceBargeInOnThirdCapture = false;
        await new Promise((r) => setTimeout(r, 15));
        if (!signal.aborted) return 2850;
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return null;
    },
    async release() {},
  };

  const mockBrain: BrainPort = {
    id: "agent-service",
    async runTurn(userText, callbacks) {
      brainInputs.push(userText);
      if (userText === "第一句问候") {
        callbacks.onDelta?.("你好呀，");
        callbacks.onDelta?.("很高兴和你自然聊天。");
        return { text: "你好呀，很高兴和你自然聊天。", channelLabel: "Agent" };
      }
      if (userText === "测试插话打断") {
        callbacks.onDelta?.("这是一段比较长的播报，");
        callbacks.onDelta?.("第二句会在你开口插话时立即停下。");
        return {
          text: "这是一段比较长的播报，第二句会在你开口插话时立即停下。",
          channelLabel: "Agent",
        };
      }
      callbacks.onDelta?.("收到你的插话了，我在听。");
      return { text: "收到你的插话了，我在听。", channelLabel: "Agent" };
    },
    async resetSession() {},
  };

  const mockTts: TtsPort = {
    id: "system-speech",
    async speak(text, onEnergy, signal) {
      spokenClauses.push(text);
      onEnergy(0.58);
      const holdMs = text.includes("比较长的播报") ? 120 : 12;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, holdMs);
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
    },
    stop() {},
  };

  const snapshots: VoiceSessionSnapshot[] = [];
  const session = new VoiceConversationSession({
    getSettings: () => DEFAULT_VOICE_CHAT_SETTINGS,
    getSttPort: () => mockStt,
    brainPort: mockBrain,
    ttsPort: mockTts,
    bootDurationMs: 10,
  });

  session.subscribe((snap) => {
    snapshots.push(snap);
    if (stateHistory[stateHistory.length - 1] !== snap.orbState) {
      stateHistory.push(snap.orbState);
    }
  });

  // 打开界面即自动开始免手触多轮对话，无需任何点击
  session.startHandsFree();

  const deadline = Date.now() + 2000;
  while (sttTurn < 5 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }

  session.pause();
  session.dispose();

  // 验证自回声“很高兴和你自然聊天。”被精准拦截，绝不送进大模型自问自答
  expect(brainInputs).toEqual(["第一句问候", "测试插话打断", "插话后的新问题"]);

  // 验证经历完整状态推进：idle -> connecting -> listening -> thinking -> speaking -> listening ...
  expect(stateHistory).toContain("connecting");
  expect(stateHistory).toContain("listening");
  expect(stateHistory).toContain("thinking");
  expect(stateHistory).toContain("speaking");

  // 第一轮首句逗号切分成了两段送入 TTS
  expect(spokenClauses[0]).toBe("你好呀，");
  expect(spokenClauses[1]).toBe("很高兴和你自然聊天。");

  // 第三次收音在第一小句播报期间触发开口插话打断，第二小句被取消，无缝进入新问题回复
  expect(spokenClauses).toContain("这是一段比较长的播报，");
  expect(spokenClauses).not.toContain("第二句会在你开口插话时立即停下。");
  expect(spokenClauses).toContain("收到你的插话了，");
  expect(spokenClauses).toContain("我在听。");
});

test("Host clip_refs.rs 预算回归：12 分钟连续免手触挂机 + 16kHz 子帧单片段直转写永不触顶 AUDIO_BUDGET_EXCEEDED，并支持重载残余预算自愈", async () => {
  let clockNow = 100_000;
  // 按真实 Host `clip_refs.rs` 规则模拟 300s 操作表 (cap 256) 与 600s Range 表 (cap 256)
  type OpEntry = { expiresAt: number; tag: string };
  let hostOps: OpEntry[] = [];
  let hostRanges: { id: string; startMs: number; expiresAt: number }[] = [];
  const openClips = new Map<string, { startMs: number; endMs: number }>();
  let seq = 0;
  let peakOps = 0;
  let peakRanges = 0;
  let transcribeCalls = 0;
  let injectReloadBudgetOnce = true;

  // 在模拟时间轴上放置两句用户发言：
  // 1) 第 720.3s 处短句（落在单个待机片段内部 -> 验证单片段直接转写快路径，仅耗 1 个 Range）
  // 2) 第 745.0s 处跨片段长句（跨越多个采样窗口 -> 验证多片段拼接转写）
  const speechSpans = [
    { startMs: 820_400, endMs: 821_300, text: "十二分钟后依然在线。" },
    { startMs: 830_200, endMs: 832_600, text: "跨窗口长句也能完整识别。" },
  ];

  const sweepHost = () => {
    hostOps = hostOps.filter((o) => clockNow < o.expiresAt);
    hostRanges = hostRanges.filter((r) => clockNow < r.expiresAt);
  };

  const rememberHostOp = (tag: string, reclaimHeadroom = 0) => {
    sweepHost();
    if (hostOps.length >= 256 + reclaimHeadroom) {
      throw Object.assign(new Error("Host 5m op budget exceeded"), {
        code: "AUDIO_BUDGET_EXCEEDED",
      });
    }
    hostOps.push({ expiresAt: clockNow + 300_000, tag });
    if (hostOps.length > peakOps) peakOps = hostOps.length;
  };

  const build16kPcmForSpan = (startMs: number, endMs: number): { bytes: Uint8Array } => {
    const sampleCount = Math.max(16, Math.round((endMs - startMs) * 16));
    const f32 = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      const tMs = startMs + i / 16;
      const speaking = speechSpans.some((s) => tMs >= s.startMs && tMs <= s.endMs);
      f32[i] = speaking ? (i % 2 === 0 ? 0.14 : -0.14) : 0.0015;
    }
    return { bytes: new Uint8Array(f32.buffer) };
  };

  const mockCtx = {
    audioCapture: {
      acquire: async () => ({
        consumerId: "consumer-long-run",
        owner: { appId: "com.reai.voice-chat", accountGeneration: "acc-1" },
        route: {
          policy: { kind: "board-first" as const },
          source: "system-default" as const,
          epoch: "ep-long",
          gap: false,
          permission: "granted" as const,
        },
      }),
      status: async () => {
        throw new Error("not used");
      },
      release: async () => undefined,
    },
    audioClips: {
      start: async ({ startMs }: { startMs: number }) => {
        if (injectReloadBudgetOnce && clockNow >= 220_000) {
          injectReloadBudgetOnce = false;
          throw Object.assign(new Error("Simulated pre-reload budget spike"), {
            code: "AUDIO_BUDGET_EXCEEDED",
          });
        }
        rememberHostOp("start");
        if (hostRanges.length >= 256) {
          throw Object.assign(new Error("Host 10m range budget exceeded"), {
            code: "AUDIO_BUDGET_EXCEEDED",
          });
        }
        const id = `r-${++seq}`;
        hostRanges.push({ id, startMs, expiresAt: clockNow + 600_000 });
        if (hostRanges.length > peakRanges) peakRanges = hostRanges.length;
        return {
          rangeId: id,
          requestId: `req-${seq}`,
          consumerId: "consumer-long-run",
          epoch: "ep-long",
          requestedStartMs: startMs,
        };
      },
      finish: async ({ rangeId, endMs }: { rangeId: string; endMs: number }) => {
        rememberHostOp(`finish:${rangeId}`);
        const range = hostRanges.find((r) => r.id === rangeId);
        if (!range) {
          throw Object.assign(new Error("Range missing"), { code: "AUDIO_RANGE_INVALID" });
        }
        range.expiresAt = clockNow + 600_000;
        const clipId = `c-${++seq}`;
        openClips.set(clipId, { startMs: range.startMs, endMs });
        expect(openClips.size).toBeLessThan(8);
        const sizeBytes = Math.round((endMs - range.startMs) * 16) * 4;
        return {
          version: 1 as const,
          clipId,
          requestId: `req-${seq}`,
          owner: { appId: "com.reai.voice-chat", accountGeneration: "acc-1" },
          epoch: "ep-long",
          requestedStartMs: range.startMs,
          requestedEndMs: endMs,
          effectiveStartMs: range.startMs,
          effectiveEndMs: endMs,
          expiresAtMs: clockNow + 300_000,
          sizeBytes,
          sampleRate: 16000 as const,
          channels: 1 as const,
          format: "f32le" as const,
        };
      },
      cancel: async ({ rangeId }: { rangeId: string }) => {
        rememberHostOp(`cancel:${rangeId}`, 16);
      },
      read: async ({
        clipId,
        offset,
        maxBytes,
      }: {
        clipId: string;
        offset: number;
        maxBytes: number;
      }) => {
        rememberHostOp(`read:${clipId}:${offset}`);
        const span = openClips.get(clipId)!;
        const { bytes } = build16kPcmForSpan(span.startMs, span.endMs);
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + maxBytes));
        let binary = "";
        for (let i = 0; i < slice.length; i++) {
          binary += String.fromCharCode(slice[i]!);
        }
        return {
          bodyBase64: btoa(binary),
          offset,
          bytes: slice.byteLength,
          eof: offset + slice.byteLength >= bytes.byteLength,
        };
      },
      transcribe: async ({ clipId }: { clipId: string }) => {
        expect(openClips.has(clipId)).toBe(true);
        rememberHostOp(`stt:${clipId}`);
        transcribeCalls += 1;
        const span = openClips.get(clipId)!;
        const matched = speechSpans.find(
          (s) => span.startMs <= s.startMs + 80 && span.endMs >= s.endMs - 80,
        );
        return {
          jobId: `job-${transcribeCalls}`,
          clipId,
          state: "complete" as const,
          transcript: matched?.text ?? "",
        };
      },
      transcriptionStatus: async ({ jobId }: { jobId: string }) => ({
        jobId,
        clipId: "c-any",
        state: "complete" as const,
        transcript: "",
      }),
      release: async ({ clipId }: { clipId: string }) => {
        // 对齐 clip_refs.rs:754-756：释放片段时退还该片段的分块 read 记录并登记 release
        hostOps = hostOps.filter((o) => !o.tag.startsWith(`read:${clipId}:`));
        rememberHostOp(`release:${clipId}`, 16);
        openClips.delete(clipId);
      },
    },
  } as unknown as Pick<AppContext, "audioCapture" | "audioClips">;

  const stt = new HostAudioClipsVadSttPort(mockCtx, {
    now: () => clockNow,
    sleep: async (ms) => {
      clockNow += ms;
    },
    requestId: () => `req-${++seq}`,
  });

  const abort = new AbortController();
  // 第 1 句在连续免手触挂机超过 12 分钟（从 100s 走到 822s）后说出，且单片段直转写成功
  const turn1 = await stt.captureUtterance(abort.signal);
  expect(turn1.text).toBe("十二分钟后依然在线。");
  const rangesAfterTurn1 = seq;

  // 第 2 句紧随其后跨窗口说出，自动走多片段拼接转写
  const turn2 = await stt.captureUtterance(abort.signal);
  expect(turn2.text).toBe("跨窗口长句也能完整识别。");
  expect(seq).toBeGreaterThan(rangesAfterTurn1);

  expect(transcribeCalls).toBe(2);
  expect(peakOps).toBeLessThan(256);
  expect(peakRanges).toBeLessThan(256);
  expect(openClips.size).toBe(0);
  await stt.release();
});

test("Seed TTS 3.0 外脑云端短句合成：按 ephemeral 契约请求并支持回退与 UTF-8 字节裁剪", async () => {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const mockGlobal = (key: string, value: unknown) => {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  };
  const spoken: string[] = [];
  let playCount = 0;
  mockGlobal("Audio", class {
    playbackRate = 1;
    async play() { playCount++; }
    pause() {}
  });
  mockGlobal("SpeechSynthesisUtterance", class {
    constructor(public text: string) {}
  });
  mockGlobal("speechSynthesis", {
    getVoices: () => [{ name: "Test", voiceURI: "test", lang: "zh-CN" }],
    speak: (item: SpeechSynthesisUtterance) => { spoken.push(item.text); },
    cancel: () => {},
  });
  try {
    await checkCloudSpeechRequest();
    expect(playCount).toBe(1);
    expect(spoken).toEqual(["没关系，换本地说说"]);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

async function checkCloudSpeechRequest() {
  const longText = "一".repeat(1400); // 4200 UTF-8 字节
  const clipped = clipUtf8Bytes(longText, 4096);
  expect(new TextEncoder().encode(clipped).byteLength).toBeLessThanOrEqual(4096);
  expect(clipped.length).toBe(1365); // 1365 * 3 = 4095 bytes，绝不截断字符

  const fetchCalls: Array<{ url: string; init: RequestInit & { endpointId?: string } }> = [];
  const cloudSettings: TtsSettings = {
    ...DEFAULT_VOICE_CHAT_SETTINGS.tts,
    provider: "wainao-tts",
    voiceId: "Tingting",
  };
  const mockHttp = {
    fetch: async (input: RequestInfo | URL, init: RequestInit & { endpointId?: string } = {}) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    },
  };

  const port = new WainaoGatewayTtsPort({ http: mockHttp }, () => cloudSettings);
  const energies: number[] = [];
  const controller = new AbortController();
  const speakPromise = port.speak("你好，外脑。", (e) => energies.push(e), controller.signal);
  // 等待 fetch 触发后尽快验证
  await new Promise((r) => setTimeout(r, 15));
  controller.abort();
  await speakPromise;

  expect(fetchCalls).toHaveLength(1);
  expect(fetchCalls[0]!.url).toBe("https://block2-api.wainao.chat/api/model-gateway/v1/audio/speech");
  expect(fetchCalls[0]!.init.endpointId).toBe("wainao-tts");
  expect(fetchCalls[0]!.init.method).toBe("POST");
  const headers = fetchCalls[0]!.init.headers as Record<string, string>;
  expect(headers["Idempotency-Key"]).toBeUndefined();
  const body = JSON.parse(String(fetchCalls[0]!.init.body)) as Record<string, unknown>;
  expect(body).toEqual({
    model: "seed-tts-3-0",
    voice: "multi_female_tuanzi_v3_uranus_bigtts",
    input: "你好，外脑。",
    response_format: "mp3",
  });
  expect(body.project_id).toBeUndefined();
  expect(energies.at(-1)).toBe(0);

  // 未授权或服务端错误时 SmartTtsRouter 自动平滑回退系统自然语音
  const failingRouter = new SmartTtsRouter(
    {
      http: {
        fetch: async () => new Response("payment required", { status: 402 }),
      },
      services: {
        call: async () => {
          throw new Error("unused");
        },
        list: async () => [],
      } as unknown as AppContext["services"],
      evidence: {
        fetch: async () => new Uint8Array(),
      } as unknown as AppContext["evidence"],
    },
    () => cloudSettings,
  );
  const fallbackEnergies: number[] = [];
  const abortFallback = new AbortController();
  const fallbackTask = failingRouter.speak("没关系，换本地说说", (e) => fallbackEnergies.push(e), abortFallback.signal);
  await new Promise((r) => setTimeout(r, 160));
  abortFallback.abort();
  await fallbackTask;
  expect(fallbackEnergies.some((e) => e > 0)).toBe(true);
}
