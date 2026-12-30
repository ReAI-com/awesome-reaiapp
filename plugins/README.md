# 官方插件

这里的插件由 ReAI 团队开发，但不属于 Driver 源码，也不会因为“官方”身份自动进入安装包或
获得特权能力。每个目录都拥有自己的依赖锁、测试、构建和打包入口；产出的 `.reaiapp` 与第三方
插件走同一套申请、审核、摘要绑定和上架流程。

在仓库根目录检查公开元数据与平台包，再进入各插件目录执行其现有脚本。

```bash
bun test scripts/
bun scripts/verify-vendor-platform.ts
```

审核状态以开发者平台的审核回执为准。
`not_submitted` 的插件只能作为源码候选验证，不能进入 Driver 的 Builtin、Catalog 随包资源或
线上货架。`publisherId: reai` 只代表发布者身份，不代表已经获批。

## 暂不上架（源码保留）

以下插件目录保留，但暂不对用户上架/展示：`pi-agent`、`dsh-agent`、`codex-app`。开放站 `legacy-app-ids` 已剔除对应 appId；商店公开目录仍以远端 `appStore` 审核状态为准。
