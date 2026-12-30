import manifest from "../app.manifest.json";
import { defineContractSuite } from "@reai/app-test/v1";

export default defineContractSuite({
  appDirectory: "..",
  hostApi: "1.1.0",
  expect: {
    surfaces: ["main"],
    readySurfaces: ["main"],
    forbiddenNetworkRequests: "all",
    noResourcesAfterUnmount: true,
  },
  scenarios: [
    {
      name: "设置页展示当前安装的版本及关于入口",
      async run({ host }) {
        const main = await host.openSurface("main");
        const settings = main.root?.querySelector<HTMLButtonElement>(".plugin-settings-open");
        if (!settings) throw new Error("没有设置入口");
        settings.click();
        const panel = main.root!.querySelector<HTMLDialogElement>("dialog.plugin-settings");
        if (!panel?.open) throw new Error("无法打开设置");
        const version = panel.querySelector<HTMLButtonElement>("[data-version]");
        if (!version?.textContent?.includes(manifest.version)) throw new Error("安装版本不一致");
        version.click();
        if (!panel.querySelector('[role="status"]')?.textContent?.startsWith(manifest.version)) {
          throw new Error("找不到本机版本更新日志");
        }
        const about = panel.querySelector<HTMLButtonElement>("[data-about]");
        if (!about?.getAttribute("aria-label")?.includes(manifest.name)) throw new Error("缺少关于插件入口");
        panel.close();
      },
    },
  ],
});
