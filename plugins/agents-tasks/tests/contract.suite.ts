import manifest from "../app.manifest.json";
import { defineContractSuite } from "@reai/app-test/v1";

/**
 * 合同套件跑的是**真实 App 代码**接在 Mock Host 上。
 *
 * B6-27：页内「+」撤除后，「新增项目」的唯一入口是 Host titlebar 动作
 * （manifest titlebarActions：add-project）。场景投递真实 Host 信封
 * （host.titlebarAction）验证打开插件内选文件夹浮层。
 */
export default defineContractSuite({
  appDirectory: "..",
  hostApi: "1.4.0",
  expect: {
    surfaces: ["main"],
    readySurfaces: ["main"],
    forbiddenNetworkRequests: "all",
    noResourcesAfterUnmount: true,
  },
  scenarios: [
    {
      name: "Host 标题栏动作打开「把文件夹加成项目」浮层",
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
        if (!main.root) throw new Error("DOM 环境不可用");
        await host.sendIntent(main.surfaceMountId, {
          source: "host.titlebarAction",
          actionId: "add-project",
          deliveryId: "contract-add-project",
          payload: { type: "add-project" },
        });
        if (!main.root.querySelector(".task-folder-picker.is-open")) {
          throw new Error("新增项目标题栏动作没有打开选文件夹浮层");
        }
      },
    },
  ],
});
