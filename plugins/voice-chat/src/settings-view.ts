import { createVoiceChatMessages, type VoiceChatMessages } from "./i18n";
import {
  DEFAULT_VOICE_CHAT_SETTINGS,
  DEFAULT_VOICE_SYSTEM_PROMPT,
  type VoiceChatPreferencesStore,
} from "./preferences-store";
import type {
  AgentMemoryMode,
  BrainMode,
  ExternalBrainTier,
  Os1Mood,
  SttProviderChoice,
  TtsProviderChoice,
  VoiceChatSettings,
} from "./types";

export interface VoiceChatPluginInfo {
  appId: string;
  version: string;
  changelogText: string;
  openExternal?: (url: string) => Promise<void>;
}

export interface VoiceChatSettingsView {
  dispose(): void;
}

/** 从完整 CHANGELOG.md 精确提取当前安装版本段落，找不到时返回 null。 */
export function extractChangelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+(\S+)/.exec(line)?.[1] === version);
  if (start === -1) return null;
  const next = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  return lines.slice(start, next === -1 ? lines.length : next).join("\n").trim();
}

export function mountVoiceChatSettingsView(
  root: HTMLElement,
  store: VoiceChatPreferencesStore,
  messages: VoiceChatMessages = createVoiceChatMessages(),
  info?: VoiceChatPluginInfo,
): VoiceChatSettingsView {
  root.innerHTML = `
    <div class="vc-settings-scroll">
      <div class="vc-settings-container">
        <header class="vc-settings-header">
          <h1 data-i18n="settings.title"></h1>
          <p data-i18n="settings.subtitle"></p>
        </header>

        <!-- 1. 对话大脑（Agent 与推理层解耦） -->
        <section class="vc-section">
          <div class="vc-section-label" data-i18n="settings.brainSection"></div>
          <div class="vc-card">
            <label class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.brainMode"></div>
                <div class="vc-row-hint" data-i18n="settings.brainModeHint"></div>
              </div>
              <select class="vc-select" data-brain-mode data-i18n-aria-label="settings.brainMode" aria-label="">
                <option value="agent-service" data-i18n="settings.brainModeAgent"></option>
                <option value="external-brain" data-i18n="settings.brainModeExternal"></option>
              </select>
            </label>

            <label class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.agentMemory"></div>
                <div class="vc-row-hint" data-i18n="settings.agentMemoryHint"></div>
              </div>
              <select class="vc-select" data-agent-memory data-i18n-aria-label="settings.agentMemory" aria-label="">
                <option value="session" data-i18n="settings.memorySession"></option>
                <option value="one-shot" data-i18n="settings.memoryOneShot"></option>
              </select>
            </label>

            <div class="vc-row" data-group-agent>
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.enableAgentTools"></div>
                <div class="vc-row-hint" data-i18n="settings.enableAgentToolsHint"></div>
              </div>
              <button class="vc-toggle" type="button" role="switch" data-agent-tools-toggle data-i18n-aria-label="settings.enableAgentTools" aria-label=""><i></i></button>
            </div>

            <div class="vc-row" data-group-agent>
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.fillerOnTool"></div>
                <div class="vc-row-hint" data-i18n="settings.fillerOnToolHint"></div>
              </div>
              <button class="vc-toggle" type="button" role="switch" data-filler-toggle data-i18n-aria-label="settings.fillerOnTool" aria-label=""><i></i></button>
            </div>

            <label class="vc-row" data-group-external hidden>
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.externalTier"></div>
                <div class="vc-row-hint" data-i18n="settings.externalTierHint"></div>
              </div>
              <select class="vc-select" data-external-tier data-i18n-aria-label="settings.externalTier" aria-label="">
                <option value="text-default" data-i18n="settings.tierDefault"></option>
                <option value="text-quality" data-i18n="settings.tierQuality"></option>
              </select>
            </label>

            <div class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.disableThinking"></div>
                <div class="vc-row-hint" data-i18n="settings.disableThinkingHint"></div>
              </div>
              <button class="vc-toggle" type="button" role="switch" data-disable-thinking data-i18n-aria-label="settings.disableThinking" aria-label=""><i></i></button>
            </div>

            <div class="vc-row vc-row-stack">
              <div class="vc-stack-head">
                <div>
                  <div class="vc-row-title" data-i18n="settings.systemPrompt"></div>
                  <div class="vc-row-hint" data-i18n="settings.systemPromptHint"></div>
                </div>
                <button class="vc-ghost-btn" type="button" data-restore-prompt data-i18n="settings.restorePrompt"></button>
              </div>
              <textarea class="vc-textarea" rows="3" data-system-prompt data-i18n-aria-label="settings.systemPrompt" aria-label=""></textarea>
            </div>
          </div>
        </section>

        <!-- 2. 语音转文本（STT · 本地模型优先） -->
        <section class="vc-section">
          <div class="vc-section-label" data-i18n="settings.sttSection"></div>
          <div class="vc-card">
            <label class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.sttProvider"></div>
                <div class="vc-row-hint" data-i18n="settings.sttProviderHint"></div>
              </div>
              <select class="vc-select" data-stt-provider data-i18n-aria-label="settings.sttProvider" aria-label="">
                <option value="host-sensevoice" data-i18n="settings.sttHostClips"></option>
                <option value="voice-plugin" data-i18n="settings.sttVoicePlugin"></option>
              </select>
            </label>

            <div class="vc-row" data-group-sensevoice>
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.sttLanguage"></div>
                <div class="vc-row-hint" data-i18n="settings.sttLanguageHint"></div>
              </div>
              <span class="vc-status-tag" data-i18n="settings.langAuto"></span>
            </div>

            <div class="vc-row" data-group-sensevoice>
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.localModelReuse"></div>
                <div class="vc-row-hint" data-i18n="settings.localModelReuseHint"></div>
              </div>
              <span class="vc-status-tag" data-i18n="settings.localModelBadge"></span>
            </div>
          </div>
        </section>

        <!-- 3. 文本转语音（TTS · 流式合成） -->
        <section class="vc-section">
          <div class="vc-section-label" data-i18n="settings.ttsSection"></div>
          <div class="vc-card">
            <label class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.ttsProvider"></div>
                <div class="vc-row-hint" data-i18n="settings.ttsProviderHint"></div>
              </div>
              <select class="vc-select" data-tts-provider data-i18n-aria-label="settings.ttsProvider" aria-label="">
                <option value="system-speech" data-i18n="settings.ttsSystem"></option>
                <option value="wainao-tts" data-i18n="settings.ttsWainaoCloud"></option>
                <option value="local-tts" data-i18n="settings.ttsLocalPlugin"></option>
              </select>
            </label>

            <div class="vc-row" data-group-tts-cloud>
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.ttsCloudModelTitle"></div>
                <div class="vc-row-hint" data-i18n="settings.ttsCloudModelHint"></div>
              </div>
              <span class="vc-status-tag" data-tts-cloud-badge>seed-tts-3-0 · Tuanzi</span>
            </div>

            <label class="vc-row" data-group-tts-voice>
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.ttsVoiceId"></div>
                <div class="vc-row-hint" data-i18n="settings.ttsVoiceIdHint"></div>
              </div>
              <input class="vc-input" type="text" data-tts-voice data-i18n-placeholder="settings.ttsVoicePlaceholder" spellcheck="false" autocomplete="off" />
            </label>

            <label class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.ttsSpeed"></div>
                <div class="vc-row-hint" data-i18n="settings.ttsSpeedHint"></div>
              </div>
              <select class="vc-select" data-tts-speed data-i18n-aria-label="settings.ttsSpeed" aria-label="">
                <option value="0.9">0.9x</option>
                <option value="1">1.0x</option>
                <option value="1.1">1.1x</option>
                <option value="1.2">1.2x</option>
              </select>
            </label>

            <div class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.clauseStreaming"></div>
                <div class="vc-row-hint" data-i18n="settings.clauseStreamingHint"></div>
              </div>
              <button class="vc-toggle" type="button" role="switch" data-clause-streaming data-i18n-aria-label="settings.clauseStreaming" aria-label=""><i></i></button>
            </div>
          </div>
        </section>

        <!-- 4. 交互与视觉（OS1 体验） -->
        <section class="vc-section">
          <div class="vc-section-label" data-i18n="settings.expSection"></div>
          <div class="vc-card">
            <div class="vc-row vc-row-stack">
              <div class="vc-row-title" data-i18n="settings.moodLabel"></div>
              <div class="vc-mood-grid" role="radiogroup" data-i18n-aria-label="settings.moodLabel" aria-label="">
                <button class="vc-mood-card" type="button" role="radio" data-mood-choice="os1-crimson">
                  <span class="vc-mood-swatch vc-swatch-crimson" aria-hidden="true"></span>
                  <span data-i18n="settings.moodOs1Crimson"></span>
                </button>
                <button class="vc-mood-card" type="button" role="radio" data-mood-choice="os1-auto">
                  <span class="vc-mood-swatch vc-swatch-auto" aria-hidden="true"></span>
                  <span data-i18n="settings.moodOs1Auto"></span>
                </button>
                <button class="vc-mood-card" type="button" role="radio" data-mood-choice="host">
                  <span class="vc-mood-swatch vc-swatch-host" aria-hidden="true"></span>
                  <span data-i18n="settings.moodHost"></span>
                </button>
              </div>
            </div>

            <div class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.autoContinue"></div>
                <div class="vc-row-hint" data-i18n="settings.autoContinueHint"></div>
              </div>
              <button class="vc-toggle" type="button" role="switch" data-auto-continue data-i18n-aria-label="settings.autoContinue" aria-label=""><i></i></button>
            </div>

            <div class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.bargeIn"></div>
                <div class="vc-row-hint" data-i18n="settings.bargeInHint"></div>
              </div>
              <button class="vc-toggle" type="button" role="switch" data-barge-in data-i18n-aria-label="settings.bargeIn" aria-label=""><i></i></button>
            </div>

            <div class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.subtitles"></div>
                <div class="vc-row-hint" data-i18n="settings.subtitlesHint"></div>
              </div>
              <button class="vc-toggle" type="button" role="switch" data-subtitles data-i18n-aria-label="settings.subtitles" aria-label=""><i></i></button>
            </div>
          </div>
        </section>

        <!-- 重置 -->
        <section class="vc-section">
          <div class="vc-section-label" data-i18n="settings.resetSection"></div>
          <div class="vc-card">
            <div class="vc-row">
              <div class="vc-row-copy">
                <div class="vc-row-title" data-i18n="settings.resetTitle"></div>
                <div class="vc-row-hint" data-i18n="settings.resetHint"></div>
              </div>
              <button class="vc-ghost-btn" type="button" data-reset-all data-i18n="settings.resetButton"></button>
            </div>
          </div>
        </section>

        <p class="vc-feedback" data-feedback role="status" hidden></p>

        <!-- 底部统一入口：版本 + 关于插件（docs/plugin-settings-and-release-notes-v1.md） -->
        <footer class="vc-settings-footer" data-plugin-info hidden>
          <button class="vc-footer-link" type="button" data-info="changelog" aria-expanded="false"></button>
          <button class="vc-footer-link" type="button" data-info="about" aria-expanded="false" data-i18n="footer.about"></button>
        </footer>

        <section class="vc-card vc-info-card" data-info-card hidden>
          <div class="vc-info-head">
            <h2 data-info-title></h2>
            <button class="vc-footer-link" type="button" data-info-close data-i18n="footer.collapse"></button>
          </div>
          <div class="vc-info-body" data-info-body></div>
        </section>
      </div>
    </div>
  `;

  const brainModeSelect = root.querySelector<HTMLSelectElement>("[data-brain-mode]")!;
  const agentMemorySelect = root.querySelector<HTMLSelectElement>("[data-agent-memory]")!;
  const agentToolsToggle = root.querySelector<HTMLButtonElement>("[data-agent-tools-toggle]")!;
  const fillerToggle = root.querySelector<HTMLButtonElement>("[data-filler-toggle]")!;
  const externalTierSelect = root.querySelector<HTMLSelectElement>("[data-external-tier]")!;
  const disableThinkingToggle = root.querySelector<HTMLButtonElement>("[data-disable-thinking]")!;
  const systemPromptArea = root.querySelector<HTMLTextAreaElement>("[data-system-prompt]")!;
  const restorePromptBtn = root.querySelector<HTMLButtonElement>("[data-restore-prompt]")!;

  const sttProviderSelect = root.querySelector<HTMLSelectElement>("[data-stt-provider]")!;

  const ttsProviderSelect = root.querySelector<HTMLSelectElement>("[data-tts-provider]")!;
  const ttsVoiceInput = root.querySelector<HTMLInputElement>("[data-tts-voice]")!;
  const ttsSpeedSelect = root.querySelector<HTMLSelectElement>("[data-tts-speed]")!;
  const clauseStreamingToggle = root.querySelector<HTMLButtonElement>("[data-clause-streaming]")!;

  const autoContinueToggle = root.querySelector<HTMLButtonElement>("[data-auto-continue]")!;
  const bargeInToggle = root.querySelector<HTMLButtonElement>("[data-barge-in]")!;
  const subtitlesToggle = root.querySelector<HTMLButtonElement>("[data-subtitles]")!;
  const resetAllBtn = root.querySelector<HTMLButtonElement>("[data-reset-all]")!;
  const feedback = root.querySelector<HTMLElement>("[data-feedback]")!;

  const footer = root.querySelector<HTMLElement>("[data-plugin-info]")!;
  const versionButton = root.querySelector<HTMLButtonElement>('[data-info="changelog"]')!;
  const aboutButton = root.querySelector<HTMLButtonElement>('[data-info="about"]')!;
  const infoCard = root.querySelector<HTMLElement>("[data-info-card]")!;
  const infoTitle = root.querySelector<HTMLElement>("[data-info-title]")!;
  const infoBody = root.querySelector<HTMLElement>("[data-info-body]")!;
  const infoClose = root.querySelector<HTMLButtonElement>("[data-info-close]")!;

  let disposed = false;
  let saveTicket = 0;
  let feedbackTextFn: (() => string) | undefined;
  let infoKind: "changelog" | "about" | null = null;

  const setToggleState = (btn: HTMLButtonElement, on: boolean) => {
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
  };

  const showGroup = (selector: string, visible: boolean) => {
    root.querySelectorAll<HTMLElement>(selector).forEach((el) => {
      el.hidden = !visible;
    });
  };

  const notify = (fn: () => string, isError = false) => {
    feedbackTextFn = fn;
    feedback.textContent = fn();
    feedback.classList.toggle("error", isError);
    feedback.hidden = false;
  };

  // 只向运行中的会话发布已保存的偏好。连续修改用最新草稿，并按顺序写入宿主。
  let draft: VoiceChatSettings | undefined;
  let pendingSave: Promise<VoiceChatSettings> | undefined;
  const persist = async (next: VoiceChatSettings, msgFn?: () => string) => {
    const ticket = ++saveTicket;
    draft = next;
    render(next);
    const save = () => store.save(next);
    pendingSave = pendingSave ? pendingSave.then(save, save) : save();
    try {
      await pendingSave;
      if (!disposed && ticket === saveTicket) {
        notify(msgFn ?? (() => messages.t("settings.saved")));
      }
    } catch (cause) {
      if (!disposed && ticket === saveTicket) {
        notify(() => messages.t("settings.saveFailed", { error: String(cause) }), true);
      }
    } finally {
      if (ticket === saveTicket) {
        draft = undefined;
        pendingSave = undefined;
        render(store.value);
      }
    }
  };

  const render = (s: VoiceChatSettings) => {
    if (disposed) return;

    brainModeSelect.value = s.brain.mode;
    showGroup("[data-group-agent]", s.brain.mode === "agent-service");
    showGroup("[data-group-external]", s.brain.mode === "external-brain");

    agentMemorySelect.value = s.brain.agentMemory;
    setToggleState(agentToolsToggle, s.brain.enableAgentTools);
    setToggleState(fillerToggle, s.brain.fillerOnToolCall);
    externalTierSelect.value = s.brain.externalBrainTier;
    setToggleState(disableThinkingToggle, s.brain.disableThinking);
    if (root.ownerDocument.activeElement !== systemPromptArea) {
      systemPromptArea.value = s.brain.systemPrompt;
    }

    sttProviderSelect.value = s.stt.provider;
    showGroup("[data-group-sensevoice]", s.stt.provider === "host-sensevoice");
    bargeInToggle.disabled = s.stt.provider !== "host-sensevoice";

    ttsProviderSelect.value = s.tts.provider;
    showGroup("[data-group-tts-voice]", s.tts.provider === "system-speech");
    showGroup("[data-group-tts-cloud]", s.tts.provider === "wainao-tts");
    const cloudBadge = root.querySelector<HTMLElement>("[data-tts-cloud-badge]");
    if (cloudBadge) {
      cloudBadge.textContent = `${s.tts.cloudModel} · ${s.tts.cloudVoice === "multi_female_tuanzi_v3_uranus_bigtts" ? messages.t("settings.ttsCloudVoiceDefault") : s.tts.cloudVoice}`;
    }
    if (root.ownerDocument.activeElement !== ttsVoiceInput) {
      ttsVoiceInput.value = s.tts.voiceId;
    }
    ttsSpeedSelect.value = String(s.tts.speed);
    setToggleState(clauseStreamingToggle, s.tts.clauseStreaming);

    root.querySelectorAll<HTMLButtonElement>("[data-mood-choice]").forEach((btn) => {
      const active = btn.dataset.moodChoice === s.experience.mood;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
    });

    setToggleState(autoContinueToggle, s.experience.autoContinueListening);
    setToggleState(bargeInToggle, !bargeInToggle.disabled && s.experience.bargeInEnabled);
    setToggleState(subtitlesToggle, s.experience.showSubtitles);
  };

  // Brain handlers
  brainModeSelect.onchange = () => {
    const cur = draft ?? store.value;
    void persist({ ...cur, brain: { ...cur.brain, mode: brainModeSelect.value as BrainMode } });
  };
  agentMemorySelect.onchange = () => {
    const cur = draft ?? store.value;
    void persist({
      ...cur,
      brain: { ...cur.brain, agentMemory: agentMemorySelect.value as AgentMemoryMode },
    });
  };
  agentToolsToggle.onclick = () => {
    const cur = draft ?? store.value;
    void persist({
      ...cur,
      brain: { ...cur.brain, enableAgentTools: !cur.brain.enableAgentTools },
    });
  };
  fillerToggle.onclick = () => {
    const cur = draft ?? store.value;
    void persist({
      ...cur,
      brain: { ...cur.brain, fillerOnToolCall: !cur.brain.fillerOnToolCall },
    });
  };
  externalTierSelect.onchange = () => {
    const cur = draft ?? store.value;
    void persist({
      ...cur,
      brain: { ...cur.brain, externalBrainTier: externalTierSelect.value as ExternalBrainTier },
    });
  };
  disableThinkingToggle.onclick = () => {
    const cur = draft ?? store.value;
    void persist({
      ...cur,
      brain: { ...cur.brain, disableThinking: !cur.brain.disableThinking },
    });
  };
  systemPromptArea.onchange = () => {
    const cur = draft ?? store.value;
    void persist({ ...cur, brain: { ...cur.brain, systemPrompt: systemPromptArea.value } });
  };
  restorePromptBtn.onclick = () => {
    const cur = draft ?? store.value;
    systemPromptArea.value = DEFAULT_VOICE_SYSTEM_PROMPT;
    void persist(
      { ...cur, brain: { ...cur.brain, systemPrompt: DEFAULT_VOICE_SYSTEM_PROMPT } },
      () => messages.t("settings.promptResetDone"),
    );
  };

  // STT handlers
  sttProviderSelect.onchange = () => {
    const cur = draft ?? store.value;
    void persist({ ...cur, stt: { ...cur.stt, provider: sttProviderSelect.value as SttProviderChoice } });
  };

  // TTS handlers
  ttsProviderSelect.onchange = () => {
    const cur = draft ?? store.value;
    void persist({ ...cur, tts: { ...cur.tts, provider: ttsProviderSelect.value as TtsProviderChoice } });
  };
  ttsVoiceInput.onchange = () => {
    const cur = draft ?? store.value;
    void persist({ ...cur, tts: { ...cur.tts, voiceId: ttsVoiceInput.value } });
  };
  ttsSpeedSelect.onchange = () => {
    const cur = draft ?? store.value;
    void persist({ ...cur, tts: { ...cur.tts, speed: Number(ttsSpeedSelect.value) } });
  };
  clauseStreamingToggle.onclick = () => {
    const cur = draft ?? store.value;
    void persist({ ...cur, tts: { ...cur.tts, clauseStreaming: !cur.tts.clauseStreaming } });
  };

  // Experience handlers
  root.querySelectorAll<HTMLButtonElement>("[data-mood-choice]").forEach((btn) => {
    btn.onclick = () => {
      const cur = draft ?? store.value;
      const mood = btn.dataset.moodChoice as Os1Mood;
      void persist({ ...cur, experience: { ...cur.experience, mood } });
    };
  });
  autoContinueToggle.onclick = () => {
    const cur = draft ?? store.value;
    void persist({
      ...cur,
      experience: { ...cur.experience, autoContinueListening: !cur.experience.autoContinueListening },
    });
  };
  bargeInToggle.onclick = () => {
    const cur = draft ?? store.value;
    void persist({
      ...cur,
      experience: { ...cur.experience, bargeInEnabled: !cur.experience.bargeInEnabled },
    });
  };
  subtitlesToggle.onclick = () => {
    const cur = draft ?? store.value;
    void persist({
      ...cur,
      experience: { ...cur.experience, showSubtitles: !cur.experience.showSubtitles },
    });
  };

  resetAllBtn.onclick = () => {
    void persist(DEFAULT_VOICE_CHAT_SETTINGS, () => messages.t("settings.resetDone"));
  };

  // Bottom Version & About compliance
  const pluginName = () => messages.t("metadata.name");
  const aboutUrl = info ? `https://open.reai.com/apps/${encodeURIComponent(info.appId)}` : "";
  const renderInfo = () => {
    if (!info) return;
    footer.hidden = false;
    versionButton.textContent = messages.t("footer.version", { version: info.version });
    versionButton.setAttribute("aria-label", messages.t("footer.versionAria", { version: info.version }));
    aboutButton.setAttribute("aria-label", messages.t("footer.aboutAria", { name: pluginName() }));
    versionButton.setAttribute("aria-expanded", String(infoKind === "changelog"));
    aboutButton.setAttribute("aria-expanded", String(infoKind === "about"));
    infoCard.hidden = infoKind === null;
    if (!infoKind) {
      infoBody.replaceChildren();
      return;
    }

    const makeNote = (text: string) => {
      const p = root.ownerDocument.createElement("p");
      p.className = "vc-info-note";
      p.textContent = text;
      return p;
    };

    if (infoKind === "changelog") {
      infoTitle.textContent = messages.t("footer.changelogTitle", { version: info.version });
      const section = extractChangelogSection(info.changelogText, info.version);
      const pre = root.ownerDocument.createElement("pre");
      pre.className = "vc-changelog-pre";
      pre.textContent = section ?? messages.t("footer.changelogMissing", { version: info.version });
      if (section) pre.lang = "zh";
      infoBody.replaceChildren(pre, ...(section ? [makeNote(messages.t("footer.changelogLangNote"))] : []));
      return;
    }

    infoTitle.textContent = messages.t("footer.aboutTitle", { name: pluginName() });
    const dl = root.ownerDocument.createElement("dl");
    dl.className = "vc-about-dl";
    for (const [term, value] of [
      [messages.t("footer.aboutPlugin"), pluginName()],
      [messages.t("footer.aboutVersion"), info.version],
      [messages.t("footer.aboutAppId"), info.appId],
      [messages.t("footer.aboutUrl"), aboutUrl],
    ]) {
      const dt = root.ownerDocument.createElement("dt");
      dt.textContent = term;
      const dd = root.ownerDocument.createElement("dd");
      dd.textContent = value;
      dl.append(dt, dd);
    }
    infoBody.replaceChildren(dl, makeNote(messages.t("footer.aboutHint")));
  };

  const toggleInfo = (kind: "changelog" | "about") => {
    infoKind = infoKind === kind ? null : kind;
    renderInfo();
    if (infoKind) infoCard.scrollIntoView?.({ block: "nearest" });
  };

  versionButton.onclick = () => toggleInfo("changelog");
  aboutButton.onclick = async () => {
    if (!info) return;
    if (info.openExternal) {
      try {
        await info.openExternal(aboutUrl);
        return;
      } catch {
        if (disposed) return;
      }
    }
    infoKind = "about";
    renderInfo();
    infoCard.scrollIntoView?.({ block: "nearest" });
  };
  infoClose.onclick = () => {
    const opener = infoKind === "about" ? aboutButton : versionButton;
    infoKind = null;
    renderInfo();
    opener.focus();
  };

  const stopPrefs = store.subscribe((settings) => render(draft ?? settings));
  const stopLocale = messages.subscribe(() => {
    messages.update(root);
    render(draft ?? store.value);
    renderInfo();
    if (feedbackTextFn) feedback.textContent = feedbackTextFn();
  });

  messages.update(root);
  render(store.value);
  renderInfo();

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      stopPrefs();
      stopLocale();
      root.replaceChildren();
    },
  };
}
