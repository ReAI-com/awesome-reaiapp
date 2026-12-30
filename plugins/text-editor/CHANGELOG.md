# 文本编辑器更新日志

## 0.1.2-dev.2

### 防止未保存修改在切换文件时丢失

候选状态：未发布。相对 `0.1.2-dev.1`，打开其他文件、切换工作文件夹或离开当前文件前会保留未保存内容并提示先保存。

- 修复：文件列表切换、工作文件夹切换和根目录返回不再静默丢弃当前文档的未保存修改。
- 改进：同一文件的刷新仍可继续，只有会丢弃编辑内容的导航被拦截。
- 新增：从文件栏打开设置，查看本机版本的更新日志和插件详情。若宿主无法打开浏览器，可复制详情页地址。

<!-- en -->

### Keep unsaved edits when switching files (candidate)

- The editor asks you to save before opening another file, changing folders or leaving a modified document. Refreshing the same file is still available.
- Open Settings from the file sidebar to read the installed version’s release notes and view plugin details. If the host cannot open a browser, copy the address shown.
