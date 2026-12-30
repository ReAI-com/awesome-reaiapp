import { defineContractSuite } from "@reai/app-test/v1";
import manifest from "../app.manifest.json";

/**
 * 合同套件：验插件本体在 Mock Host 上符合平台规范。
 * 真正的「拉起 pi → 调工具 → 出答案」链路由 Host 侧 Rust 测试与
 * driver-v2-verify 的探针覆盖；这里只锁接口形状。
 */
export default defineContractSuite({
  appDirectory: "..",
  hostApi: "1.3.0",
  expect: {
    surfaces: ["main"],
    commands: [],
    intents: [],
    readySurfaces: ["main"],
    forbiddenNetworkRequests: "all",
    noResourcesAfterUnmount: true,
  },
  scenarios: [
    {
      name: "设置可查看安装版本，关于入口失败时保留应用地址，语言切换不关闭设置",
      async run({ host }) {
        host.setLocale("en");
        const main = await host.openSurface("main");
        const root = main.root!;
        document.body.append(root);
        try {
          const trigger = root.querySelector<HTMLButtonElement>(".plugin-settings-open")!;
          if (trigger.textContent !== "Settings") throw new Error("Settings did not use the initial language");
          trigger.click();
          const panel = root.querySelector<HTMLDialogElement>("dialog.plugin-settings")!;
          if (!panel.open) throw new Error("Settings dialog did not open");
          const version = panel.querySelector<HTMLButtonElement>("[data-version]")!;
          const about = panel.querySelector<HTMLButtonElement>("[data-about]")!;
          const body = panel.querySelector<HTMLElement>("[role=status]")!;
          version.click();
          if (body.hidden || !body.textContent?.startsWith(manifest.version) || body.textContent.includes("\n## ")) {
            throw new Error("Could not find the installed release notes");
          }
          host.setLocale("zh");
          await new Promise(resolve => setTimeout(resolve, 0));
          if (version.textContent !== "版本 " + manifest.version || about.textContent !== "关于插件" || !panel.open) {
            throw new Error("Settings language was not updated in place");
          }
          about.click();
          await new Promise(resolve => setTimeout(resolve, 0));
          if (body.hidden || !body.textContent?.includes("https://open.reai.com/apps/" + manifest.appId)) {
            throw new Error("Unavailable navigation lost the app-specific URL");
          }
          panel.querySelector<HTMLButtonElement>("header button")!.click();
          if (panel.open) throw new Error("Settings dialog stayed open");
        } finally {
          await host.unmountSurface(main.surfaceMountId);
          root.remove();
        }
      },
    },
    {
      name: "main surface 能挂载并 ready",
      async run({ host, expect }) {
        const main = await host.openSurface("main");
        expect(main).toBeOpen();
      },
    },
  ],
});
