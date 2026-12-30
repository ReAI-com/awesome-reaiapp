import type { AppContext } from "@reai/app-sdk/v1";
import manifest from "../app.manifest.json";
import notes from "../CHANGELOG.md" with { type: "text" };

/** 版本来自本机安装包。老版宿主没有外链能力时保留可复制的详情地址。 */
export function mountSettings(root: HTMLElement, ctx: AppContext) {
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "plugin-settings-open";
  trigger.setAttribute("aria-haspopup", "dialog");
  root.querySelector(".task-list-actions")!.append(trigger);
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
  const section = notes.split(/^## +/m).slice(1).find((entry) => entry.split(/\s/)[0] === manifest.version);
  let english = false;
  let showUrl = false;
  const update = () => {
    trigger.textContent = english ? "Settings" : "设置";
    heading.textContent = `${manifest.name} · ${trigger.textContent}`;
    panel.setAttribute("aria-label", heading.textContent);
    close.setAttribute("aria-label", english ? "Close" : "关闭");
    version.textContent = `${english ? "Version" : "版本"} ${manifest.version}`;
    version.setAttribute("aria-label", english ? `View release notes for ${manifest.version}` : `查看版本 ${manifest.version} 的更新日志`);
    about.textContent = english ? "About this plugin" : "关于插件";
    about.setAttribute("aria-label", `${english ? "About " : "关于"}${manifest.name}`);
    body.textContent = showUrl
      ? `${english ? "Could not open your browser. Retry or copy the address." : "无法打开浏览器，请重试或复制地址。"}\n${url}`
      : section?.replace(/^### +/gm, "").trim() || (english ? "Release notes unavailable." : "本版本暂无更新日志。");
  };
  const stop = ctx.locale.onChange(({ locale }) => { english = locale === "en"; update(); });
  trigger.onclick = () => { body.hidden = true; panel.showModal(); };
  close.onclick = () => panel.close();
  panel.onkeydown = (event) => event.stopPropagation();
  version.onclick = () => { showUrl = false; body.hidden = false; update(); };
  about.onclick = async () => {
    const surfaces = ctx.surfaces as typeof ctx.surfaces & { openExternal?(url: string): Promise<void> };
    try {
      if (surfaces.openExternal) { await surfaces.openExternal(url); return; }
    } catch { /* 保留本地入口和重试方式。 */ }
    showUrl = true;
    body.hidden = false;
    update();
  };
  return () => { stop(); panel.remove(); trigger.remove(); };
}
