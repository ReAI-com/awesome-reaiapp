import type { VoiceChatMessages } from "./i18n";
import { mountOs1OrbCanvas } from "./os1-orb-canvas";
import type { VoiceChatPreferencesStore } from "./preferences-store";
import type { VoiceChatSettings, VoiceSessionSnapshot } from "./types";
import type { VoiceConversationSession } from "./voice-session";

export interface VoiceStageView {
  toggleOrBargeIn(): void;
  resumeIfAuto(): void;
  resetSession(): void;
  refresh(): void;
  dispose(): void;
}

export interface VoiceStageActions {
  openPermissions?(): void;
  openManagedResources?(): void;
}

const MIC_ON_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>';

const PAUSE_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="9" x2="9" y1="5" y2="19"/><line x1="15" x2="15" y1="5" y2="19"/></svg>';

export function mountVoiceStageView(
  root: HTMLElement,
  preferences: VoiceChatPreferencesStore,
  messages: VoiceChatMessages,
  session?: VoiceConversationSession,
  actions?: VoiceStageActions,
): VoiceStageView {
  root.innerHTML = `
    <section class="vc-stage-shell" data-vc-stage data-mood="os1-crimson">
      <div class="vc-stage-card">
        <div class="vc-stage-top">
          <div class="vc-stage-badges">
            <span class="vc-live-pill" data-live-pill hidden>
              <i class="vc-live-dot" aria-hidden="true"></i>
              <span data-live-text></span>
            </span>
            <span class="vc-brain-pill" data-brain-pill></span>
          </div>
          <p class="vc-state-whisper" data-state-label role="status" aria-live="polite"></p>
        </div>

        <div class="vc-orb-zone">
          <button class="vc-orb-trigger" type="button" data-orb-trigger data-i18n-aria-label="stage.orbAria" aria-label="">
            <canvas class="vc-orb-canvas" data-orb-canvas width="320" height="320"></canvas>
          </button>
          <p class="vc-subtitle" data-subtitle aria-live="polite"></p>
        </div>

        <div class="vc-stage-bottom">
          <button class="vc-auth-cta" type="button" data-auth-cta hidden></button>
          <button class="vc-call-cta" type="button" data-call-cta>
            <span class="vc-call-cta-icon" data-call-icon>${PAUSE_ICON}</span>
            <span data-call-label></span>
          </button>
        </div>
      </div>
    </section>
  `;

  const shell = root.querySelector<HTMLElement>("[data-vc-stage]")!;
  const livePill = root.querySelector<HTMLElement>("[data-live-pill]")!;
  const liveText = root.querySelector<HTMLElement>("[data-live-text]")!;
  const brainPill = root.querySelector<HTMLElement>("[data-brain-pill]")!;
  const stateLabel = root.querySelector<HTMLElement>("[data-state-label]")!;
  const orbTrigger = root.querySelector<HTMLButtonElement>("[data-orb-trigger]")!;
  const canvas = root.querySelector<HTMLCanvasElement>("[data-orb-canvas]")!;
  const subtitle = root.querySelector<HTMLElement>("[data-subtitle]")!;
  const authCta = root.querySelector<HTMLButtonElement>("[data-auth-cta]")!;
  const callCta = root.querySelector<HTMLButtonElement>("[data-call-cta]")!;
  const callIcon = root.querySelector<HTMLElement>("[data-call-icon]")!;
  const callLabel = root.querySelector<HTMLElement>("[data-call-label]")!;

  const orb = mountOs1OrbCanvas(canvas, shell);

  let transientToast: (() => string) | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  // 当未传入真实会话时（极简离线快照单测），提供只读初始快照
  let latestSnap: VoiceSessionSnapshot = session?.state ?? {
    orbState: "listening",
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

  const clearToastTimer = () => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  };

  const formatBrainBadge = (settings: VoiceChatSettings, snap: VoiceSessionSnapshot): string => {
    if (snap.activeBrainLabel) return snap.activeBrainLabel;
    if (settings.brain.mode === "agent-service") {
      return messages.t("stage.brainBadgeAgent");
    }
    return messages.t("stage.brainBadgeExternal");
  };

  const stateWhisperText = (snap: VoiceSessionSnapshot): string => {
    if (snap.permissionBlocked) {
      return messages.t("stage.permissionNeeded");
    }
    if (snap.managedResourceBlocked) {
      return messages.t("stage.resourceNeeded");
    }
    if (snap.statusCode === "LOCAL_STT_MODEL_UNAVAILABLE" && snap.orbState === "idle") {
      return messages.t("stage.sttModelNeeded");
    }
    if (snap.statusCode === "TTS_PLAYBACK_FAILED" && snap.orbState === "idle") {
      return messages.t("stage.ttsPlaybackFailed");
    }
    if (snap.statusCode && snap.orbState === "idle") {
      return snap.statusDetail || messages.t("stage.errorRetry");
    }
    switch (snap.orbState) {
      case "connecting":
        return messages.t("stage.stateConnecting");
      case "listening":
        if (snap.transcribing) return messages.t("stage.stateTranscribing");
        if (snap.hearingSpeech) return messages.t("stage.stateHearing");
        return messages.t("stage.stateListening");
      case "thinking":
        if (snap.waitingUserLabel) {
          return messages.t("stage.stateWaitingUser", { label: snap.waitingUserLabel });
        }
        return messages.t("stage.stateThinking");
      case "speaking":
        return messages.t("stage.stateSpeaking");
      default:
        return messages.t("stage.stateIdle");
    }
  };

  const syncView = () => {
    if (disposed) return;
    const settings = preferences.value;
    const snap = latestSnap;
    const active = snap.orbState !== "idle" && !snap.paused;

    shell.dataset.mood = settings.experience.mood;
    shell.dataset.orbState = snap.orbState;
    orb.refreshPalette();
    orb.setState(snap.orbState);

    livePill.hidden = !active;
    liveText.textContent = snap.hearingSpeech
      ? messages.t("stage.hearingBadge")
      : messages.t("stage.micActiveBadge");
    brainPill.textContent = formatBrainBadge(settings, snap);
    stateLabel.textContent = transientToast ? transientToast() : stateWhisperText(snap);

    const subText = snap.subtitleText.trim();
    const isEmptySubtitle = subText.length === 0;
    const shouldShowSubtitle = settings.experience.showSubtitles && !isEmptySubtitle;
    subtitle.textContent = subText;
    subtitle.dataset.empty = isEmptySubtitle ? "empty" : "filled";
    subtitle.dataset.role = snap.subtitleRole ?? "";
    subtitle.dataset.visible = shouldShowSubtitle ? "true" : "false";

    if (snap.permissionBlocked && actions?.openPermissions) {
      authCta.hidden = false;
      authCta.textContent = messages.t("stage.openPermissions");
      authCta.onclick = () => actions.openPermissions?.();
    } else if (snap.managedResourceBlocked && actions?.openManagedResources) {
      authCta.hidden = false;
      authCta.textContent = messages.t("stage.openResources");
      authCta.onclick = () => actions.openManagedResources?.();
    } else {
      authCta.hidden = true;
      authCta.onclick = null;
    }

    callCta.dataset.active = active ? "true" : "false";
    callIcon.innerHTML = active ? PAUSE_ICON : MIC_ON_ICON;
    callLabel.textContent = active
      ? messages.t("stage.pauseCall")
      : messages.t("stage.resumeCall");
  };

  orbTrigger.onclick = () => {
    if (session) {
      session.interactWithOrb();
    } else {
      latestSnap = {
        ...latestSnap,
        paused: !latestSnap.paused,
        orbState: latestSnap.paused ? "listening" : "idle",
      };
      syncView();
    }
  };

  callCta.onclick = () => {
    if (session) {
      session.togglePause();
    } else {
      latestSnap = {
        ...latestSnap,
        paused: !latestSnap.paused,
        orbState: latestSnap.paused ? "listening" : "idle",
      };
      syncView();
    }
  };

  const stopSession = session
    ? session.subscribe((snap) => {
        latestSnap = snap;
        syncView();
      })
    : () => undefined;

  const stopPrefs = preferences.subscribe(() => {
    syncView();
  });

  const stopLocale = messages.subscribe(() => {
    messages.update(root);
    syncView();
  });

  messages.update(root);
  syncView();

  // 打开「语音对话」即自动进入免手触连续对话
  session?.startHandsFree();

  return {
    toggleOrBargeIn() {
      if (session) {
        session.interactWithOrb();
      }
    },
    resumeIfAuto() {
      if (session && (latestSnap.permissionBlocked || latestSnap.managedResourceBlocked)) {
        session.startHandsFree();
      }
    },
    resetSession() {
      clearToastTimer();
      void session?.resetConversation();
      transientToast = () => messages.t("stage.sessionResetToast");
      syncView();
      toastTimer = setTimeout(() => {
        if (!disposed) {
          transientToast = null;
          syncView();
        }
      }, 1800);
    },
    refresh() {
      orb.refreshPalette();
      syncView();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearToastTimer();
      stopSession();
      stopPrefs();
      stopLocale();
      orb.dispose();
      orbTrigger.onclick = null;
      callCta.onclick = null;
      authCta.onclick = null;
      root.replaceChildren();
    },
  };
}

export function mountVoiceStageWithEnergy(
  root: HTMLElement,
  preferences: VoiceChatPreferencesStore,
  messages: VoiceChatMessages,
  createSession: (setEnergy: (energy: number | null) => void) => VoiceConversationSession,
  actions?: VoiceStageActions,
): { view: VoiceStageView; session: VoiceConversationSession } {
  let energyBridge: ((energy: number | null) => void) | null = null;
  const session = createSession((energy) => {
    energyBridge?.(energy);
  });
  const view = mountVoiceStageView(root, preferences, messages, session, actions);
  const canvas = root.querySelector<HTMLCanvasElement>("[data-orb-canvas]");
  // 复用 canvas 上的数据属性事件通道将实时人声/TTS 能量送入同一实例
  if (canvas) {
    energyBridge = (energy) => {
      canvas.dispatchEvent(
        new CustomEvent("vc-orb-energy", { detail: energy }),
      );
    };
  }
  return { view, session };
}
