import {
  AppError,
  defineApp,
  isSystemTaskReturnIntent,
  type HostTitlebarActionIntent,
} from "@reai/app-sdk/v1";
import manifest from "../app.manifest.json";
import { RuntimeEventBus, SmartBrainRouter } from "./brain-port";
import { createVoiceChatMessages } from "./i18n";
import { VoiceChatPreferencesStore } from "./preferences-store";
import { CHANGELOG_TEXT } from "./release-notes";
import { mountVoiceChatSettingsView, type VoiceChatSettingsView } from "./settings-view";
import { createSttPort } from "./stt-port";
import { mountNavigation } from "./surface-navigation";
import { SmartTtsRouter } from "./tts-port";
import type { SttPort } from "./types";
import "./voice-chat.css";
import { VoiceConversationSession } from "./voice-session";
import { mountVoiceStageWithEnergy, type VoiceStageView } from "./voice-stage-view";

interface VoiceChatActiveController {
  openSettings(): void;
  navigateRoot(): void;
  toggleCall(): void;
}

export default defineApp({
  activate(ctx) {
    // 所有事件、命令与 Surface 必须在注册窗口关闭前同步完成注册
    const messages = createVoiceChatMessages(ctx.locale);
    const preferences = new VoiceChatPreferencesStore(ctx.storage.private("voice-chat-settings"));
    const eventBus = new RuntimeEventBus();

    ctx.events.onCloud((event) => {
      eventBus.emitCloud(event);
    });
    ctx.events.onLocalAgent((event) => {
      eventBus.emitAgent(event);
    });

    let activeController: VoiceChatActiveController | undefined;
    let mountGeneration = 0;

    ctx.commands.register("com.reai.voice-chat.back-to-root", async () => {
      if (!activeController) {
        throw new AppError({
          code: "com.reai.voice-chat/NO_ACTIVE_VIEW",
          userMessage: messages.t("nav.noView"),
          retryable: true,
        });
      }
      activeController.navigateRoot();
      return {};
    });

    ctx.commands.register("com.reai.voice-chat.open-settings", async () => {
      if (!activeController) {
        throw new AppError({
          code: "com.reai.voice-chat/NO_ACTIVE_VIEW",
          userMessage: messages.t("nav.noView"),
          retryable: true,
        });
      }
      activeController.openSettings();
      return {};
    });

    ctx.commands.register("com.reai.voice-chat.toggle-call", async () => {
      if (!activeController) {
        throw new AppError({
          code: "com.reai.voice-chat/NO_ACTIVE_VIEW",
          userMessage: messages.t("nav.noView"),
          retryable: true,
        });
      }
      activeController.toggleCall();
      return { ok: true };
    });

    ctx.surfaces.register("main", async (surface) => {
      const generation = ++mountGeneration;
      await preferences.load().catch(() => undefined);

      let stageView: VoiceStageView | undefined;
      let settingsView: VoiceChatSettingsView | undefined;
      let voiceSession: VoiceConversationSession | undefined;
      let page: "root" | "settings" = "root";

      let cachedSttProvider = preferences.value.stt.provider;
      let cachedSttPort: SttPort = createSttPort(ctx, preferences.value.stt);
      const getSttPort = (): SttPort => {
        const nextStt = preferences.value.stt;
        if (nextStt.provider !== cachedSttProvider) {
          const prev = cachedSttPort;
          cachedSttProvider = nextStt.provider;
          cachedSttPort = createSttPort(ctx, nextStt);
          void prev.release().catch(() => undefined);
        }
        return cachedSttPort;
      };

      const brainPort = new SmartBrainRouter(ctx, eventBus, () => preferences.value.brain);
      const ttsPort = new SmartTtsRouter(ctx, () => preferences.value.tts);

      const navigation = mountNavigation(surface, {
        rootLabel: () => messages.t("metadata.name"),
        backLabel: () => messages.t("nav.back"),
        rootCommand: "com.reai.voice-chat.back-to-root",
        menu: () => [
          {
            key: "settings",
            label: messages.t("nav.settings"),
            command: { commandId: "com.reai.voice-chat.open-settings" },
          },
        ],
        onBack: () => controller.navigateRoot(),
      });

      const controller: VoiceChatActiveController = {
        openSettings() {
          page = "settings";
          rootHost.hidden = true;
          settingsHost.hidden = false;
          navigation.publish({ key: "settings", label: messages.t("nav.settings") });
        },
        navigateRoot() {
          page = "root";
          settingsHost.hidden = true;
          rootHost.hidden = false;
          navigation.publish(null);
          stageView?.refresh();
        },
        toggleCall() {
          if (page === "settings") {
            controller.navigateRoot();
          }
          stageView?.toggleOrBargeIn();
        },
      };

      navigation.content.innerHTML =
        '<div class="vc-view-host" data-vc-page="root"></div><div class="vc-view-host" data-vc-page="settings" hidden></div>';
      const rootHost = navigation.content.querySelector<HTMLElement>('[data-vc-page="root"]')!;
      const settingsHost = navigation.content.querySelector<HTMLElement>('[data-vc-page="settings"]')!;

      try {
        const mounted = mountVoiceStageWithEnergy(
          rootHost,
          preferences,
          messages,
          (setEnergy) =>
            new VoiceConversationSession({
              getSettings: () => preferences.value,
              getSttPort,
              brainPort,
              ttsPort,
              onEnergy: setEnergy,
            }),
          {
            openPermissions: () => {
              void ctx.systemTasks
                .open({
                  target: "app-permissions",
                  returnIntent: { action: "resume-voice" },
                })
                .catch(() => undefined);
            },
            openManagedResources: () => {
              void ctx.systemTasks
                .open({
                  target: "app-managed-resources",
                  returnIntent: { action: "resume-voice" },
                })
                .catch(() => undefined);
            },
          },
        );
        stageView = mounted.view;
        voiceSession = mounted.session;

        settingsView = mountVoiceChatSettingsView(settingsHost, preferences, messages, {
          appId: manifest.appId,
          version: manifest.version,
          changelogText: CHANGELOG_TEXT,
          openExternal: ctx.surfaces.openExternal?.bind(ctx.surfaces),
        });

        if (generation !== mountGeneration) {
          stageView.dispose();
          voiceSession.dispose();
          settingsView.dispose();
          await cachedSttPort.release().catch(() => undefined);
          navigation.dispose();
          return;
        }

        activeController = controller;
        navigation.publish(null);

        const applySurfaceIntent = (raw: unknown) => {
          if (isSystemTaskReturnIntent(raw)) {
            if (page === "settings") controller.navigateRoot();
            stageView?.resumeIfAuto();
            return;
          }
          const intent = raw as Partial<HostTitlebarActionIntent<{ type?: unknown }>> | null;
          if (intent?.source !== "host.titlebarAction") return;
          if (intent.actionId === "new-session" && intent.payload?.type === "new-session") {
            if (page === "settings") controller.navigateRoot();
            stageView?.resetSession();
          } else if (intent.actionId === "settings" && intent.payload?.type === "open-settings") {
            if (page === "settings") controller.navigateRoot();
            else controller.openSettings();
          }
        };

        applySurfaceIntent(surface.initialIntent);
        const stopIntent = surface.onIntent(applySurfaceIntent);
        const stopLocale = messages.subscribe(() => {
          navigation.publish(
            page === "settings" ? { key: "settings", label: messages.t("nav.settings") } : null,
          );
        });

        navigation.ready();
        surface.ready();

        return async () => {
          stopIntent();
          stopLocale();
          if (activeController === controller) activeController = undefined;
          settingsView?.dispose();
          stageView?.dispose();
          voiceSession?.dispose();
          await brainPort.resetSession().catch(() => undefined);
          await cachedSttPort.release().catch(() => undefined);
          navigation.dispose();
        };
      } catch (cause) {
        surface.fail(
          new AppError({
            code: "com.reai.voice-chat/MOUNT_FAILED",
            userMessage: messages.t("nav.mountFailed"),
            retryable: true,
            cause,
          }),
        );
        settingsView?.dispose();
        stageView?.dispose();
        voiceSession?.dispose();
        await cachedSttPort.release().catch(() => undefined);
        navigation.fail(messages.t("nav.mountFailed"));
        return () => navigation.dispose();
      }
    });
  },
});
