import type { AppContext } from "@reai/app-sdk/v1";
import manifest from "../app.manifest.json";
import changelog from "../CHANGELOG.md" with { type: "text" };
import zh from "../assets/locales/zh.json";
import en from "../assets/locales/en.json";

type Surfaces = AppContext["surfaces"] & { openExternal?(url: string): Promise<void> };

/** Keep settings independent from the document and its editor instance. */
export function createEditorSettings(surfaces: Surfaces) {
  const url = `https://open.reai.com/apps/${encodeURIComponent(manifest.appId)}`;
  const entry = changelog.split(/^## +/m).slice(1).find((text) => text.split(/\s/)[0] === manifest.version);
  const notes = entry?.slice(manifest.version.length).split("<!-- en -->");
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "te-settings-open";
  trigger.setAttribute("aria-haspopup", "dialog");
  const panel = document.createElement("dialog");
  panel.className = "te-settings";
  panel.innerHTML = `<header><h2></h2><button type="button"></button></header>
    <div role="status" hidden></div>
    <footer><button type="button" data-version></button><button type="button" data-about></button></footer>`;
  const heading = panel.querySelector("h2")!;
  const close = panel.querySelector("button")!;
  const status = panel.querySelector("div")!;
  const version = panel.querySelector<HTMLButtonElement>("[data-version]")!;
  const about = panel.querySelector<HTMLButtonElement>("[data-about]")!;
  let locale: "zh" | "en" = "zh";
  let content: "notes" | "address" | undefined;
  let request = 0;

  function render() {
    const { settings: labels, metadata } = locale === "en" ? en : zh;
    trigger.textContent = labels.title;
    heading.textContent = `${metadata.name} · ${labels.title}`;
    panel.setAttribute("aria-label", heading.textContent);
    close.textContent = labels.close;
    version.textContent = labels.version.replace("{version}", manifest.version);
    version.setAttribute("aria-label", labels.viewNotes.replace("{version}", manifest.version));
    about.textContent = labels.about;
    about.setAttribute("aria-label", labels.aboutName.replace("{name}", metadata.name));
    status.hidden = !content;
    status.textContent = content === "address" ? `${labels.retry}\n${url}`
      : content === "notes" ? notes?.[locale === "en" ? 1 : 0]?.replace(/^### +/gm, "").trim() || labels.unavailable : "";
  }
  trigger.onclick = () => panel.showModal();
  close.onclick = () => panel.close();
  panel.onkeydown = (event) => event.stopPropagation();
  version.onclick = () => { request++; content = content === "notes" ? undefined : "notes"; render(); };
  about.onclick = async () => {
    const id = ++request;
    if (surfaces.openExternal) {
      try {
        await surfaces.openExternal(url);
        if (id === request) { content = undefined; render(); }
        return;
      } catch { /* Older hosts can still show the exact address. */ }
    }
    if (id === request) { content = "address"; render(); }
  };
  render();
  return {
    attach(page: HTMLElement) {
      if (panel.open) panel.close();
      page.querySelector(".te-files-title")!.append(trigger);
      page.append(panel);
    },
    setLocale(value: "zh" | "en") { locale = value; render(); },
  };
}
