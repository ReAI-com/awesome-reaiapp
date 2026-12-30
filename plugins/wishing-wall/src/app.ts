import { mountSettings } from "./settings";
import { AppError, defineApp, type AppContext } from "@reai/app-sdk/v1";
import { mountWishingWallView } from "./wishing-wall-view";
import "./wishing-wall.css";

/**
 * AI许愿墙 —— 桌面端浏览、发布和共鸣，身份链路未就绪时保存本地草稿。
 *
 * on-demand 激活：侧栏点进来才 mount。无 commands（v1 不绑硬件键）。
 * 网络经 Host Broker。仅用户主动提交时上传本次输入，不自动重发本地草稿。
 */
export default defineApp({
  async activate(ctx: AppContext) {
    ctx.surfaces.register("main", async (surface) => {
      let stopSettings: (() => void) | undefined;
      let view: ReturnType<typeof mountWishingWallView> | undefined;
      try {
        view = mountWishingWallView(surface.root, ctx);
        stopSettings = mountSettings(surface.root, ctx);
        surface.ready();
      } catch (cause) {
        stopSettings?.();
        view?.dispose();
        surface.fail(
          new AppError({
            code: "com.reai.wishing-wall/SURFACE_INIT_FAILED",
            userMessage: "无法打开 AI许愿墙",
            retryable: true,
            cause,
          }),
        );
        return;
      }
      return () => { stopSettings?.(); view?.dispose(); };
    });
  },

  async deactivate() {},
});
