import type { AppContext } from "@reai/app-sdk/v1";
import manifest from "../app.manifest.json";
import notes from "../CHANGELOG.md" with { type: "text" };
import { t } from "./browser-i18n";

/** Keep installed-version notes local. Only the Host can handle external navigation. */
export function mountSettings(root: HTMLElement, ctx: AppContext, openInDrawer: (url: string) => Promise<void>) {
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "plugin-settings-open";
  trigger.setAttribute("aria-haspopup", "dialog");
  root.querySelector(".rb-actions")!.append(trigger);
  const panel = document.createElement("dialog");
  panel.className = "plugin-settings";
  panel.innerHTML = `<header><strong></strong><button type="button">×</button></header>
    <div role="status" hidden></div>
    <footer><button type="button" data-version></button><button type="button" data-about></button></footer>`;
  root.append(panel);
  const heading = panel.querySelector("strong")!;
  const close = panel.querySelector("button")!;
  const body = panel.querySelector("div")!;
  const version = panel.querySelector<HTMLButtonElement>("[data-version]")!;
  const about = panel.querySelector<HTMLButtonElement>("[data-about]")!;
  const url = `https://open.reai.com/apps/${encodeURIComponent(manifest.appId)}`;
  const section = notes.split(/^## +/m).slice(1).find(entry => entry.split(/\s/)[0] === manifest.version);
  let generation = 0;
  let showUrl = false;

  const update = () => {
    const labels = {
      name: t("metadata.name"),
      title: t("settings.title"),
      close: t("settings.close"),
      version: t("settings.version"),
      view: t("settings.view"),
      about: t("settings.about"),
      aboutName: t("settings.aboutName"),
      unavailable: t("settings.unavailable"),
      missing: t("settings.missing"),
    };
    trigger.textContent = labels.title;
    heading.textContent = `${labels.name} · ${labels.title}`;
    panel.setAttribute("aria-label", heading.textContent);
    close.setAttribute("aria-label", labels.close);
    version.textContent = `${labels.version} ${manifest.version}`;
    version.setAttribute("aria-label", labels.view.replace("{version}", manifest.version));
    about.textContent = labels.about;
    about.setAttribute("aria-label", labels.aboutName.replace("{name}", labels.name));
    body.textContent = showUrl
      ? `${labels.unavailable}\n${url}`
      : section?.replace(/^### +/gm, "").trim() || labels.missing;
  };
  update();
  const stop = ctx.locale?.onChange(() => update());
  trigger.onclick = () => {
    generation++;
    about.disabled = false;
    body.hidden = true;
    panel.showModal();
  };
  close.onclick = () => panel.close();
  panel.onkeydown = event => event.stopPropagation();
  version.onclick = () => {
    generation++;
    about.disabled = false;
    showUrl = false;
    body.hidden = false;
    update();
  };
  about.onclick = async () => {
    const current = ++generation;
    about.disabled = true;
    const surfaces = ctx.surfaces as typeof ctx.surfaces & { openExternal?(url: string): Promise<void> };
    try {
      if (surfaces.openExternal) { await surfaces.openExternal(url); return; }
      await openInDrawer(url);
      if (current === generation) panel.close();
      return;
    } catch { /* Keep the exact address available for retry. */ }
    finally { if (current === generation) about.disabled = false; }
    if (current !== generation || !panel.open) return;
    showUrl = true;
    body.hidden = false;
    update();
  };
  return () => { generation++; stop?.(); panel.remove(); trigger.remove(); };
}
