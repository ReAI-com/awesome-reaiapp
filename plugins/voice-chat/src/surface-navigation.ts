import { AppError, createSurfaceLayout, type SurfaceHandle, type SurfaceNavigationInput } from "@reai/app-sdk/v1";

export function mountNavigation(
  surface: SurfaceHandle,
  options: {
    rootLabel(): string;
    backLabel(): string;
    rootCommand: string;
    menu(): NonNullable<SurfaceNavigationInput["menu"]>;
    onBack(): void;
  },
) {
  const layout = createSurfaceLayout(surface.root);
  layout.frame.style.background = "var(--bg)";
  layout.frame.style.color = "var(--text-primary)";
  Object.assign(layout.body.style, { display: "flex", flexDirection: "column", overflow: "hidden" });

  const back = surface.root.ownerDocument.createElement("button");
  back.type = "button";
  back.dataset.navigationBack = "";
  back.className = "vc-fallback-back";
  back.hidden = true;
  back.onclick = () => options.onBack();

  const content = surface.root.ownerDocument.createElement("div");
  content.className = "vc-navigation-content";
  content.dataset.navigationContent = "";
  Object.assign(content.style, { flex: "1 1 0", minHeight: "0", minWidth: "0", overflow: "hidden" });
  layout.body.append(back, content);
  content.setAttribute("aria-busy", "true");

  let revision = 0;
  let stopped = false;
  let page: { key: string; label: string } | null = null;
  let chain = Promise.resolve();

  const report = (error: unknown) => {
    if (error instanceof AppError && error.code === "SURFACE_SESSION_STALE") return;
    if (!stopped) surface.reportError(error);
  };

  const buildInput = (rev: number): SurfaceNavigationInput => ({
    revision: rev,
    breadcrumbs: page
      ? [{ key: "root", label: options.rootLabel(), command: { commandId: options.rootCommand } }, { ...page }]
      : [{ key: "root", label: options.rootLabel() }],
    ...(page ? { back: { commandId: options.rootCommand } } : {}),
    menu: page ? [] : options.menu(),
  });

  const publish = (next: { key: string; label: string } | null) => {
    if (stopped) return;
    page = next;
    back.textContent = options.backLabel();
    const navigation = surface.navigation;
    back.hidden = !!navigation || page === null;
    if (!navigation) {
      surface.reportNav?.(page);
      return;
    }
    const input = buildInput(++revision);
    chain = chain.then(async () => {
      if (stopped) return;
      try {
        await navigation.register(input);
      } catch (error) {
        // activate 注册通知与首次 navigation.register 可能在同一轮 IPC 交错，延迟一个微窗口重试一次
        if (error instanceof AppError && error.code === "SURFACE_NAV_COMMAND_UNDECLARED" && !stopped) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (!stopped) {
            await navigation.register(buildInput(++revision));
          }
          return;
        }
        throw error;
      }
    }).catch(report);
  };

  return {
    content,
    publish,
    ready() {
      content.removeAttribute("aria-busy");
    },
    fail(message: string) {
      content.removeAttribute("aria-busy");
      content.textContent = message;
    },
    dispose() {
      if (stopped) return;
      stopped = true;
      back.onclick = null;
      const navigation = surface.navigation;
      if (navigation) chain = chain.then(() => navigation.clear(++revision)).catch(report);
      layout.dispose();
    },
  };
}
