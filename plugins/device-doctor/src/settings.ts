import type { AppContext } from "@reai/app-sdk/v1";
import manifest from "../app.manifest.json";
import notes from "../CHANGELOG.md" with { type: "text" };

const messages = {
  "zh": {
    "title": "设置",
    "name": "设备诊断助手",
    "close": "关闭",
    "version": "版本",
    "view": "查看版本 {version} 的更新日志",
    "about": "关于插件",
    "aboutName": "关于{name}",
    "unavailable": "无法打开插件详情，请重试或复制下方地址。",
    "missing": "本版本暂无更新日志。"
  },
  "en": {
    "title": "Settings",
    "name": "Device Doctor",
    "close": "Close",
    "version": "Version",
    "view": "View release notes for {version}",
    "about": "About this plugin",
    "aboutName": "About {name}",
    "unavailable": "Could not open the plugin details. Retry or copy the address below.",
    "missing": "No release notes are available for this version."
  }
};

/** Keep installed-version notes local. Only the Host can handle external navigation. */
export function mountSettings(root: HTMLElement, ctx: AppContext) {
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "plugin-settings-open";
  trigger.setAttribute("aria-haspopup", "dialog");
  root.querySelector(".device-doctor-note-row")!.append(trigger);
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
  let english = ctx.locale?.getSnapshot().locale === "en";
  const update = () => {
    const labels = english ? messages.en : messages.zh;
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
  const stop = ctx.locale?.onChange(({ locale }) => { english = locale === "en"; update(); });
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
    } catch { /* Keep the exact address available for retry. */ }
    finally { if (current === generation) about.disabled = false; }
    if (current !== generation || !panel.open) return;
    showUrl = true;
    body.hidden = false;
    update();
  };
  return () => { generation++; stop?.(); panel.remove(); trigger.remove(); };
}
