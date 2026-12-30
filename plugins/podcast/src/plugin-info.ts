import { appId, version } from "../app.manifest.json";
import notes from "../CHANGELOG.md" with { type: "text" };
import { bindAttribute, bindText, t, podcastLocale } from "./podcast-i18n";

const current = notes.split(/^## +/m).slice(1).find(section => section.split(/\s/)[0] === version);
const url = "https://open.reai.com/apps/" + encodeURIComponent(appId);

export function pluginInfo(open?: (url: string) => Promise<void>): HTMLElement {
  const panel = document.createElement("footer");
  panel.className = "plugin-info";
  const log = document.createElement("button");
  const about = document.createElement("button");
  log.type = about.type = "button";
  bindText(log, () => t("pluginInfo.version", { version }));
  bindAttribute(log, "aria-label", () => t("pluginInfo.show", { version }));
  bindText(about, () => t("pluginInfo.about"));
  const release = document.createElement("div");
  const fallback = document.createElement("div");
  fallback.setAttribute("role", "status");
  bindText(release, () => podcastLocale() === "en" && current
    ? [version, t("pluginInfo.currentNotes")].join("\n")
    : current?.replace(/^### +/gm, "").trim() || t("pluginInfo.missing"));
  bindText(fallback, () => [t("pluginInfo.failed"), url].join("\n"));
  release.hidden = fallback.hidden = true;
  log.setAttribute("aria-expanded", "false");
  log.onclick = () => {
    release.hidden = !release.hidden;
    fallback.hidden = true;
    log.setAttribute("aria-expanded", String(!release.hidden));
  };
  about.onclick = async () => {
    fallback.hidden = true;
    if (open) {
      try { await open(url); return; } catch { /* Offer the exact address and retry. */ }
    }
    fallback.hidden = false;
  };
  panel.append(log, about, release, fallback);
  return panel;
}
