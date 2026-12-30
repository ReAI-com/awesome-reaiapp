import { afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { readFileSync } from "node:fs";
import type { LocaleClient, LocaleSnapshot } from "@reai/app-sdk/v1";
import manifest from "../app.manifest.json";
import enLocale from "../assets/locales/en.json";
import zhLocale from "../assets/locales/zh.json";
import pkg from "../package.json";
import { createVoiceChatMessages } from "../src/i18n";
import {
  normalizeVoiceChatSettings,
  VoiceChatPreferencesStore,
} from "../src/preferences-store";
import { CHANGELOG_TEXT } from "../src/release-notes";
import { extractChangelogSection, mountVoiceChatSettingsView } from "../src/settings-view";
import { mountVoiceStageView } from "../src/voice-stage-view";

beforeAll(() => {
  if (typeof document === "undefined") {
    GlobalRegistrator.register();
  }
});

afterEach(() => {
  document.body.replaceChildren();
});

function createTestLocale(initial = "zh") {
  let current = initial;
  const listeners = new Set<(snap: LocaleSnapshot) => void>();
  const snapshot = () => ({ locale: current, fallbackLocale: "en", revision: 1 }) as unknown as LocaleSnapshot;
  return {
    client: {
      getSnapshot: snapshot,
      onChange(fn: (snap: LocaleSnapshot) => void) {
        listeners.add(fn);
        fn(snapshot());
        return () => listeners.delete(fn);
      },
    } as LocaleClient,
    set(next: string) {
      current = next;
      for (const fn of listeners) fn(snapshot());
    },
  };
}

function flattenKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "object" && v !== null) {
      keys.push(...flattenKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

test("中英文语言包键树与占位符完全对齐，Manifest 与 package.json 版本一致", () => {
  expect(pkg.version).toBe(manifest.version);
  expect(flattenKeys(zhLocale)).toEqual(flattenKeys(enLocale));
  expect(CHANGELOG_TEXT).toBe(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"));
  expect(extractChangelogSection(CHANGELOG_TEXT, manifest.version)).toContain(`## ${manifest.version}`);
});

test("从旧版预览配置与退役引擎配置自动迁移到统一 Agent、免手触连续收音、Seed TTS 3.0 与原版橙底白环", () => {
  const migrated = normalizeVoiceChatSettings({
    schemaVersion: 1,
    brain: { mode: "custom-openai", agentRuntime: "dsh" },
    stt: { provider: "voice-plugin", language: "auto" },
    tts: { provider: "fish-audio", speed: 1.0, clauseStreaming: true },
    experience: { mood: "os1-auto", showSubtitles: false, autoContinueListening: true, bargeInEnabled: true },
  });
  expect(migrated.schemaVersion).toBe(2);
  expect(migrated.brain.mode).toBe("external-brain");
  expect(migrated.brain.agentRuntime).toBe("auto");
  expect(migrated.brain.enableAgentTools).toBe(true);
  expect(migrated.stt.provider).toBe("host-sensevoice");
  expect(migrated.tts.provider).toBe("system-speech");
  expect(migrated.tts.cloudModel).toBe("seed-tts-3-0");
  expect(migrated.tts.cloudVoice).toBe("multi_female_tuanzi_v3_uranus_bigtts");
  expect(migrated.experience.mood).toBe("os1-crimson");
  expect(migrated.experience.showSubtitles).toBe(true);

  const cloudMigrated = normalizeVoiceChatSettings({
    schemaVersion: 2,
    tts: { provider: "wainao", cloudModel: "seed-tts-2-0", voiceId: "Tingting" },
  });
  expect(cloudMigrated.tts.provider).toBe("wainao-tts");
  expect(cloudMigrated.tts.cloudModel).toBe("seed-tts-3-0");
  expect(cloudMigrated.tts.cloudVoice).toBe("multi_female_tuanzi_v3_uranus_bigtts");
  expect(cloudMigrated.tts.voiceId).toBe("Tingting");
});

test("OS1 主界面默认启用暖珊瑚橙底白环与统一 Agent 标识，进入连续倾听态并支持暂停/继续与双语实时切换", async () => {
  const root = document.createElement("div");
  document.body.append(root);

  const memory = new Map<string, unknown>();
  const store = new VoiceChatPreferencesStore({
    get: async <T>(k: string) => memory.get(k) as T | undefined,
    set: async (k: string, v: unknown) => {
      memory.set(k, v);
    },
  });
  const locale = createTestLocale("zh");
  const messages = createVoiceChatMessages(locale.client);
  const stage = mountVoiceStageView(root, store, messages);

  const shell = root.querySelector<HTMLElement>("[data-vc-stage]")!;
  const stateLabel = root.querySelector<HTMLElement>("[data-state-label]")!;
  const orbBtn = root.querySelector<HTMLButtonElement>("[data-orb-trigger]")!;
  const ctaBtn = root.querySelector<HTMLButtonElement>("[data-call-cta]")!;
  const brainPill = root.querySelector<HTMLElement>("[data-brain-pill]")!;

  expect(shell.dataset.mood).toBe("os1-crimson");
  expect(shell.dataset.orbState).toBe("listening");
  expect(stateLabel.textContent).toBe("正在倾听 · 直接开口即可交流");
  expect(brainPill.textContent).toBe("Agent");
  expect(ctaBtn.dataset.active).toBe("true");
  expect(ctaBtn.textContent).toContain("暂停倾听");

  // 修改设置：切换为外脑极速流式与 OS1 自适应暖调
  await store.save({
    ...store.value,
    brain: { ...store.value.brain, mode: "external-brain" },
    experience: { ...store.value.experience, mood: "os1-auto" },
  });
  expect(shell.dataset.mood).toBe("os1-auto");
  expect(brainPill.textContent).toBe("外脑极速流式");

  // 实时切换英文不卸载 DOM
  locale.set("en");
  expect(stateLabel.textContent).toBe("Listening · Just start speaking");
  expect(brainPill.textContent).toBe("External Brain Stream");

  // 点击圆环或暂停按钮进入静默暂停态，再次点击恢复连续倾听
  orbBtn.click();
  expect(shell.dataset.orbState).toBe("idle");
  expect(stateLabel.textContent).toBe("Paused · Tap the circle to resume");

  ctaBtn.click();
  expect(shell.dataset.orbState).toBe("listening");

  stage.dispose();
});

test("设置页支持四层解耦真实通道切换、Seed TTS 3.0 与联网工具开关，且底部版本与关于插件入口均可用", async () => {
  const root = document.createElement("div");
  document.body.append(root);

  const memory = new Map<string, unknown>();
  const store = new VoiceChatPreferencesStore({
    get: async <T>(k: string) => memory.get(k) as T | undefined,
    set: async (k: string, v: unknown) => {
      memory.set(k, v);
    },
  });
  const locale = createTestLocale("zh");
  const messages = createVoiceChatMessages(locale.client);
  const opened: string[] = [];
  const view = mountVoiceChatSettingsView(root, store, messages, {
    openExternal: async (url) => {
      opened.push(url);
      throw new Error("offline");
    },
    appId: manifest.appId,
    version: manifest.version,
    changelogText: CHANGELOG_TEXT,
  });

  const externalRows = [...root.querySelectorAll<HTMLElement>("[data-group-external]")];
  expect(externalRows.every((el) => el.hidden)).toBe(true);

  const toolsToggle = root.querySelector<HTMLButtonElement>("[data-agent-tools-toggle]")!;
  expect(toolsToggle.getAttribute("aria-checked")).toBe("true");
  toolsToggle.click();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(store.value.brain.enableAgentTools).toBe(false);

  const brainSelect = root.querySelector<HTMLSelectElement>("[data-brain-mode]")!;
  brainSelect.value = "external-brain";
  brainSelect.dispatchEvent(new Event("change"));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(store.value.brain.mode).toBe("external-brain");
  expect(externalRows.every((el) => !el.hidden)).toBe(true);

  const ttsSelect = root.querySelector<HTMLSelectElement>("[data-tts-provider]")!;
  const cloudRow = root.querySelector<HTMLElement>("[data-group-tts-cloud]")!;
  const voiceRow = root.querySelector<HTMLElement>("[data-group-tts-voice]")!;
  expect(cloudRow.hidden).toBe(true);
  expect(voiceRow.hidden).toBe(false);

  ttsSelect.value = "wainao-tts";
  ttsSelect.dispatchEvent(new Event("change"));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(store.value.tts.provider).toBe("wainao-tts");
  expect(cloudRow.hidden).toBe(false);
  expect(voiceRow.hidden).toBe(true);
  expect(root.querySelector<HTMLElement>("[data-tts-cloud-badge]")?.textContent).toBe(
    "seed-tts-3-0 · 团子",
  );

  ttsSelect.value = "local-tts";
  ttsSelect.dispatchEvent(new Event("change"));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(store.value.tts.provider).toBe("local-tts");
  expect(cloudRow.hidden).toBe(true);
  expect(voiceRow.hidden).toBe(true);

  const footerBtns = [...root.querySelectorAll<HTMLButtonElement>("[data-plugin-info] button")];
  expect(footerBtns.map((b) => b.textContent)).toEqual([`版本 ${manifest.version}`, "关于插件"]);
  expect(footerBtns[0]!.getAttribute("aria-label")).toBe(`查看版本 ${manifest.version} 的更新日志`);
  expect(footerBtns[1]!.getAttribute("aria-label")).toBe("关于 语音对话");

  footerBtns[0]!.click();
  expect(root.querySelector(".vc-changelog-pre")?.textContent).toContain(`## ${manifest.version}`);

  footerBtns[1]!.click();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(opened).toEqual(["https://open.reai.com/apps/com.reai.voice-chat"]);
  expect(root.querySelector(".vc-about-dl")?.textContent).toContain(
    "https://open.reai.com/apps/com.reai.voice-chat",
  );

  locale.set("en");
  expect(footerBtns[0]!.textContent).toBe(`Version ${manifest.version}`);
  expect(root.querySelector("[data-info-title]")?.textContent).toBe("About Voice Chat");

  view.dispose();
});

test("连续修改不同设置时排队保存，失败后恢复到最后一次已保存状态", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const writes: unknown[] = [];
  let completeFirst!: () => void;
  let fail = false;
  const store = new VoiceChatPreferencesStore({
    async get() { return undefined; },
    async set(_, value) {
      if (fail) throw new Error("storage error");
      writes.push(value);
      if (writes.length === 1) await new Promise<void>((resolve) => { completeFirst = resolve; });
    },
  });
  const view = mountVoiceChatSettingsView(root, store, createVoiceChatMessages());
  const tools = root.querySelector<HTMLButtonElement>("[data-agent-tools-toggle]")!;
  const subtitles = root.querySelector<HTMLButtonElement>("[data-subtitles]")!;
  tools.click();
  subtitles.click();
  expect(writes).toHaveLength(1);
  expect(store.value.brain.enableAgentTools).toBe(true);
  completeFirst();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(writes).toHaveLength(2);
  expect(store.value.experience.showSubtitles).toBe(false);
  expect(store.value.brain.enableAgentTools).toBe(false);
  fail = true;
  root.querySelector<HTMLButtonElement>("[data-reset-all]")!.click();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(tools.getAttribute("aria-checked")).toBe("false");
  expect(subtitles.getAttribute("aria-checked")).toBe("false");
  expect(root.querySelector("[data-feedback]")?.textContent).toContain("storage error");
  view.dispose();
});
