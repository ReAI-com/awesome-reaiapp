import { defineContractSuite } from "@reai/app-test/v1";

import manifest from "../app.manifest.json";

export default defineContractSuite({
  appDirectory: "..", hostApi: "1.25.0",
  expect: {
    surfaces: ["main"], commands: [], intents: [], readySurfaces: ["main"],
    forbiddenNetworkRequests: "all", noResourcesAfterUnmount: true,
  },
  scenarios: [{
    name: "文件未授权时仍可在设置中查看安装版本、切换语言并获取关于地址",
    async run({ host }) {
      host.setLocale("en");
      const surface = await host.openSurface("main");
      try {
        const root = surface.root!;
        const action = (name: string) => root.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
        if (action("settings").textContent !== "Settings") throw new Error("Missing settings");
        action("settings").click();
        action("version").click();
        if (!root.querySelector(".files-settings-info")?.textContent?.startsWith(manifest.version)) throw new Error("Installed release missing");
        host.setLocale("zh");
        await new Promise(resolve => setTimeout(resolve, 0));
        if (action("about").textContent !== "关于插件" || action("version").textContent !== "版本 " + manifest.version) throw new Error("Locale not updated");
        action("about").click();
        await new Promise(resolve => setTimeout(resolve, 0));
        if (!root.querySelector(".files-settings-info")?.textContent?.includes("https://open.reai.com/apps/" + manifest.appId)) throw new Error("Missing details link");
        action("closeSettings").click();
        if (root.querySelector(".files-settings")) throw new Error("Settings dialog stayed open");
      } finally {
        await host.unmountSurface(surface.surfaceMountId);
      }
    },
  }, {
    name: "Host 未开放 resources.files@1 时说明原因，不伪造数据或原生文件选择",
    async run({ host }) {
      const surface = await host.openSurface("main");
      await new Promise((resolve) => setTimeout(resolve, 20));
      const text = surface.root?.textContent ?? "";
      if (!text.includes("文件访问暂未开放") && !text.includes("File access is not available yet")) throw new Error(`Not-open state missing: ${text.slice(0, 200)}`);
      if (surface.root?.querySelector('input[type="file"]')) throw new Error("Native file input forbidden");
      if (surface.root?.querySelector(".files-row")) throw new Error("No entries may render without the Host provider");
    },
  }],
});
