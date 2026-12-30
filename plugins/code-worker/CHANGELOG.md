# 更新日志

## 0.2.2

### 并发同步时保留最新计划（候选）

- 修复较早发出的查询迟到时将新计划错误标记为撤回的问题。并发更新冲突后重新读取计划。
- 在设置底部查看当前安装版本的更新日志和插件详情。宿主无法打开浏览器时，可复制详情页地址。

<!-- en -->

### Keep the latest plans during concurrent updates (candidate)

- A delayed response can no longer mark a newly added plan as withdrawn.
- Open the release notes and plugin details from Settings. If the host cannot open a browser, copy the address shown.
