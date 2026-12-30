import type { AppContext } from "@reai/app-sdk/v1";
import manifest from "../app.manifest.json";
import changelog from "../CHANGELOG.md" with { type: "text" };

// The Host may provide this optional SDK method on newer installations.
export type PluginSurfaces = AppContext["surfaces"] & { openExternal?(url: string): Promise<void> };
type Translate = (key: string, params?: Record<string, string>) => string;

export function createPluginInfo(t: Translate, english: () => boolean, surfaces?: PluginSurfaces) {
  const url = `https://open.reai.com/apps/${encodeURIComponent(manifest.appId)}`;
  const entry = changelog.split(/^## +/m).slice(1).find((text) => text.split(/\s/)[0] === manifest.version);
  const notes = entry?.slice(manifest.version.length).split("<!-- en -->");
  const footer = document.createElement("footer");
  footer.className = "plugin-info";
  footer.innerHTML = `<div role="status" hidden></div><button type="button" data-version></button><button type="button" data-about></button>`;
  const status = footer.querySelector("div")!;
  const version = footer.querySelector<HTMLButtonElement>("[data-version]")!;
  const about = footer.querySelector<HTMLButtonElement>("[data-about]")!;
  let content: "notes" | "address" | undefined;
  let request = 0;

  function render(container?: HTMLElement) {
    version.textContent = t("pluginInfo.version", { version: manifest.version });
    version.setAttribute("aria-label", t("pluginInfo.viewNotes", { version: manifest.version }));
    about.textContent = t("pluginInfo.about");
    about.setAttribute("aria-label", t("pluginInfo.aboutName", { name: t("metadata.name") }));
    status.hidden = !content;
    status.textContent = content === "address" ? `${t("pluginInfo.retry")}\n${url}`
      : content === "notes" ? notes?.[english() ? 1 : 0]?.replace(/^### +/gm, "").trim() || t("pluginInfo.unavailable") : "";
    if (container && footer.parentElement !== container) container.append(footer);
  }
  version.onclick = () => { request++; content = content === "notes" ? undefined : "notes"; render(); };
  about.onclick = async () => {
    const id = ++request;
    if (surfaces?.openExternal) {
      try {
        await surfaces.openExternal(url);
        if (id === request) { content = undefined; render(); }
        return;
      } catch { /* Keep the address selectable and the action available for retry. */ }
    }
    if (id === request) { content = "address"; render(); }
  };
  return render;
}
