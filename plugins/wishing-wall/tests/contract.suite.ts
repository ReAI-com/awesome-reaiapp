import manifest from "../app.manifest.json";
import { defineContractSuite } from "@reai/app-test/v1";

/**
 * 合同套件：覆盖 装→启用→卸载 的基础路径。
 *
 * 许愿墙无 commands（v1 不绑硬件键），唯一 surface 是 main。
 * `/api/home` 由 Mock Host 截获并返回确定性响应；合同套件不得绕过 Host 发真实网络请求。
 */
export default defineContractSuite({
  appDirectory: "..",
  hostApi: "1.1.0",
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
      name: "main surface 能挂载并 ready",
      async run({ host, expect }) {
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
        expect(main).toBeOpen();
      },
    },
  ],
});
