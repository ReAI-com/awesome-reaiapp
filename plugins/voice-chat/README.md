# 语音对话 (`com.reai.voice-chat`)

官方免手触实时语音对话插件。界面参照电影《她》（*Her*，2013）原片中的 OS1 画面还原（饱和暖朱红画布 + 饱满高对比纯白圆环与横向三叶螺旋思考丝带），打开即进入连续自然对话闭环：

1. **① 语音采集与免手触起停（VAD）**：`audio.capture@1` + `audio.clips@1` 滚动 PCM 能量起音检测与自然停顿判停。
2. **② 语音转文本（STT）**：默认使用宿主内置离线 `sensevoice-int8` 模型转写，设置页可切换外部语音转写服务。
3. **③ 模型 / Agent 大脑**：默认连接 `agent.session@2`（Pi / Claude Code / Codex / OpenCode），在受管运行时未就绪时自动平滑回退 `cloud.model.invoke@1` 外脑多轮流式对话。
4. **④ 流式口语返回**：自动剥离 Markdown 与 `<think>` 推理块，按中文标点子句流式切分输出。
5. **⑤ 文本转语音（TTS）与开口插话（Barge-in）**：首句生成即刻通过本机自然语音（或可选外部 TTS 服务）播报，播报期间开口说话自动打断并无缝进入下一轮倾听。

## 开放平台身份配置

复制 `submission.identity.example.json` 为本地 `submission.identity.json`（已忽略，不入库），并在 `app.manifest.json` 填入开放平台「开发者中心」创建的公开 `publisherId` 与 `oauthAppId`（需勾选 `model-gateway:invoke` 权限范围）。切勿在仓库中保存任何密钥。

## 本地开发构建与测试

由于 `0.2.0` 申请了宿主受审能力（`audio.capture@1`、`audio.clips@1`、`agent.session@2`），在获得平台正式签名审批前请使用 `--local-dev` 脚本本地打包与侧载验收：

```bash
bun install
bun run validate:local
bun run typecheck
bun run test
bun run build:local
bun run test:contract
bun run pack:local
```

本地侧载包输出为 `voice-chat-0.2.0.reaiapp`，可在 ReAI Board 开启「开发者模式」后从本地导入验证。
