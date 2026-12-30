import { expect, test } from "bun:test";
import type { AppContext, CloudGenerateOptions, CloudGenerateResult } from "@reai/app-sdk/v1";
import { AgentServiceBrainPort, ExternalBrainPort, RuntimeEventBus, SmartBrainRouter } from "../src/brain-port";
import { DEFAULT_VOICE_CHAT_SETTINGS as settings } from "../src/preferences-store";
import { ClauseStreamBuffer, isMeaningfulTranscript } from "../src/spoken-text";
import type { BrainPort, SttPort, TtsPort } from "../src/types";
import { VoiceConversationSession } from "../src/voice-session";

function sessionWith(
  capture: SttPort["captureUtterance"],
  runTurn: BrainPort["runTurn"] = async () => ({ text: "" }),
  speak: TtsPort["speak"] = async () => {},
) {
  let releases = 0;
  const stt: SttPort = {
    id: "host-sensevoice",
    captureUtterance: capture,
    async release() { releases++; },
  };
  const session = new VoiceConversationSession({
    getSettings: () => settings,
    getSttPort: () => stt,
    brainPort: { id: "agent-service", runTurn, async resetSession() {} },
    ttsPort: { id: "system-speech", speak, stop() {} },
    bootDurationMs: 0,
  });
  return { session, releases: () => releases };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("快速暂停再继续只重启一次收音，不复用已经取消的循环", async () => {
  let captures = 0;
  const { session } = sessionWith(async (signal) => {
    captures++;
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { text: "迟到的识别结果" };
  });
  session.startHandsFree();
  session.pause();
  session.startHandsFree();
  session.startHandsFree();
  await tick();
  session.dispose();
  expect(captures).toBe(2);
  expect(session.state.orbState).toBe("listening");
  expect(session.state.subtitleText).toBe("");
});

test("转写失败后暂停并释放麦克风，重试时不丢失启动请求", async () => {
  let captures = 0;
  const { session, releases } = sessionWith(async () => {
    captures++;
    throw Object.assign(new Error("missing permission"), { code: "AUDIO_PERMISSION_DENIED" });
  });
  session.subscribe((s) => {
    if (s.permissionBlocked && captures === 1) session.startHandsFree();
  });
  session.startHandsFree();
  await tick();
  expect(captures).toBe(2);
  expect(releases()).toBe(2);
  expect(session.state.paused).toBe(true);
  expect(session.state.permissionBlocked).toBe(true);
  session.dispose();
});

test("中断后旧回复不会重写字幕、累计轮次或继续播报", async () => {
  const spoken: string[] = [];
  let complete!: () => void;
  const { session } = sessionWith(async () => ({ text: "提问" }), async (_, callbacks) => {
    await new Promise<void>((resolve) => { complete = resolve; });
    callbacks.onDelta?.("迟到的回答。");
    return { text: "迟到的回答。" };
  }, async (text) => { spoken.push(text); });
  session.startHandsFree();
  await tick();
  session.pause();
  complete();
  await tick();
  expect(session.state.subtitleText).toBe("提问");
  expect(session.state.turnCount).toBe(0);
  expect(spoken).toEqual([]);
  session.dispose();
});

function cloudBrain(bus: RuntimeEventBus, generateText: (o: CloudGenerateOptions) => Promise<CloudGenerateResult>) {
  const aiApi = {
    listModels: async () => [{ id: "text-default", kind: "text", label: "Default", isDefault: true }],
    generateText,
    transcribe: async () => ({ invocationId: "unused", text: "" }),
    cancel: async () => ({ cancelled: true, upstreamStopped: true }),
  } as AppContext["aiApi"];
  return new ExternalBrainPort({ aiApi }, bus, () => settings.brain);
}

test("外脑即时完成或调用失败都要解除订阅，迟到的增量不能串到下一回合", async () => {
  const bus = new RuntimeEventBus();
  const deltas: string[] = [];
  let id = "";
  const port = cloudBrain(bus, async ({ invocationId }) => {
    const first = !id;
    id = invocationId;
    if (!first) throw new Error("generation failed");
    return { invocationId, stream: false, text: "答案" };
  });
  const ask = () => port.runTurn("问题", { onDelta: (s) => deltas.push(s) }, new AbortController().signal);
  await ask();
  bus.emitCloud({ type: "ai.stream.delta", sequence: 1, invocationId: id, text: "迟到" });
  await expect(ask()).rejects.toThrow("generation failed");
  bus.emitCloud({ type: "ai.stream.delta", sequence: 1, invocationId: id, text: "失败后" });
  expect(deltas).toEqual(["答案"]);
});

test("外脑以最终回复补齐增量缺失的结尾，纯推理块不得回填为口语答案", async () => {
  const bus = new RuntimeEventBus();
  const deltas: string[] = [];
  const port = cloudBrain(bus, async ({ invocationId }) => {
    if (deltas.length) return { invocationId, stream: false, text: "<think>不要展示</think>" };
    bus.emitCloud({ type: "ai.stream.delta", invocationId, sequence: 1, text: "上半句，" });
    bus.emitCloud({ type: "ai.stream.done", invocationId, sequence: 2, text: "上半句，下半句。" });
    return { invocationId, stream: true };
  });
  await port.runTurn("问题", { onDelta: (s) => deltas.push(s) }, new AbortController().signal);
  expect(deltas.join("")).toBe("上半句，下半句。");
  const result = await port.runTurn("再问", {}, new AbortController().signal);
  expect(result.text).toBe("");
});

test("Agent 在受理回合期间被打断，收到标识后立即取消并丢弃缓存事件", async () => {
  const bus = new RuntimeEventBus();
  const controller = new AbortController();
  const cancelled: unknown[] = [];
  const deltas: string[] = [];
  const turn = { sessionId: "s", turnId: "t" };
  const agent = {
    backends: async () => ({ backends: [{ backend: "pi", available: true }] }),
    createSession: async () => ({ sessionId: "s" }),
    startTurn: async () => {
      bus.emitAgent({ ...turn, type: "message", sequence: 1, text: "过期" });
      controller.abort();
      return turn;
    },
    waitForTurn: async () => ({ status: "completed", text: "过期" }),
    cancel: async (ref: unknown) => { cancelled.push(ref); },
  } as unknown as AppContext["agent"];
  const port = new AgentServiceBrainPort({ agent }, bus, () => settings.brain);
  await expect(port.runTurn("问题", { onDelta: (s) => deltas.push(s) }, controller.signal))
    .rejects.toMatchObject({ code: "AGENT_CANCELLED" });
  expect(cancelled).toEqual([turn]);
  expect(deltas).toEqual([]);
});

test("静音幻觉按同一规则归一化，不把流式代码块读出", () => {
  expect(isMeaningfulTranscript("Thank you for watching!")).toBe(false);
  expect(isMeaningfulTranscript("字幕由 Amara.org 社区提供")).toBe(false);
  expect(isMeaningfulTranscript("Thank you")).toBe(true);
  const buffer = new ClauseStreamBuffer();
  const fence = "`".repeat(3);
  expect(buffer.pushDelta(fence + "ts\nconst code = 1;", true)).toEqual([]);
  expect(buffer.pushDelta("\n" + fence + "只读这句。", true)).toEqual(["只读这句。"]);
  expect(buffer.flush()).toEqual([]);
});

test("语音播报出错时提示失败并释放麦克风，不留在说话状态", async () => {
  const { session, releases } = sessionWith(async () => ({ text: "提问" }), async () => ({
    text: "回答。",
  }), async () => {
    throw Object.assign(new Error("speech failed"), { code: "TTS_PLAYBACK_FAILED" });
  });
  session.startHandsFree();
  await tick();
  expect(session.state.statusCode).toBe("TTS_PLAYBACK_FAILED");
  expect(session.state.paused).toBe(true);
  expect(session.state.orbState).toBe("idle");
  expect(releases()).toBe(1);
  session.dispose();
});

test("Agent 打断后不等待卡住的工具和轮询请求，晚到事件不再播报", async () => {
  const bus = new RuntimeEventBus();
  const turn = { sessionId: "session", turnId: "turn" };
  const controller = new AbortController();
  const deltas: string[] = [];
  const never = new Promise<never>(() => {});
  const agent = {
    backends: async () => ({ backends: [{ backend: "pi", available: true }] }),
    createSession: async () => ({ sessionId: turn.sessionId }),
    startTurn: async () => turn,
    waitForTurn: () => {
      controller.abort();
      return never;
    },
    events: () => never,
    cancel: () => never,
  } as unknown as AppContext["agent"];
  const port = new AgentServiceBrainPort({ agent }, bus, () => settings.brain);
  await expect(port.runTurn("提问", { onDelta: (s) => deltas.push(s) }, controller.signal))
    .rejects.toMatchObject({ code: "AGENT_CANCELLED" });
  bus.emitAgent({ ...turn, type: "message", sequence: 1, text: "迟到的事件" });
  expect(deltas).toEqual([]);
}, 1000);

test("Agent 权限被拒后不向外脑重发用户语音文本", async () => {
  let attempts = 0;
  const denied = Object.assign(new Error("denied"), { code: "AGENT_SESSION_PERMISSION_DENIED" });
  const ctx = {
    agent: { backends: async () => { throw denied; } },
    aiApi: { listModels: async () => { attempts++; return []; } },
  } as unknown as Pick<AppContext, "agent" | "aiApi">;
  const router = new SmartBrainRouter(ctx, new RuntimeEventBus(), () => settings.brain);
  await expect(router.runTurn("提问", {}, new AbortController().signal)).rejects.toBe(denied);
  expect(attempts).toBe(0);
});
