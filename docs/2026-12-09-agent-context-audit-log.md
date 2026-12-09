# 2026-12-09 Agent 上下文审计与清理记录

## 1. 背景与定位

本文档记录 2026-12-07 至 2026-12-09 对本仓库根规则软链化与残留 worktree 的清理记录，存放在 `docs/` 按需查阅。

## 2. 本次改动清单

| PR / 动作 | 合并 Commit | 改动范围 | 具体变更 |
| :--- | :--- | :--- | :--- |
| [ReAI-com/awesome-reaiapp#47](https://github.com/ReAI-com/awesome-reaiapp/pull/47) | `2def0d3b1e` | `CLAUDE.md` | 新增 `CLAUDE.md -> AGENTS.md` 相对符号链接并纳入仓库跟踪，使 Claude Code 与 Codex 共享同一份根事实源，防止后续双份手改发生漂移。 |
| 本地 worktree 清理 | — | `.worktree/` 等 | 核验零改动且零未合并提交后清理 6 个废旧嵌套 worktree；8 个在途/未合并或非 git 目录原样保留。 |

## 3. 验证结果

- 合入前核验 `CLAUDE.md` 为指向 `AGENTS.md` 的有效相对软链且内容完全一致。

## 4. 明确未动的内容与原因

- **`AGENTS.md` 正文**（3.1 KB）：精简准确且路径全部有效，原样保留。
- **各插件与示例技能目录**：属于公开插件示例与规范资产，原样保留。

## 5. 复盘：做对了什么 / 发现或踩过哪些坑

- **发现的坑**：原仓库虽在本地工作区存在未跟踪的 `CLAUDE.md` 拷贝，但远端默认分支上并未跟踪该文件，且本地 `origin` 仍指向迁仓前的旧地址 `kongkang/awesome-reaiapp`。本次 PR 已正确合入现行上游 `ReAI-com/awesome-reaiapp`。

## 6. 后续异常排查与回退指南

- **可能征兆**：本地主工作区若因历史未跟踪的实体 `CLAUDE.md` 与远程软链冲突导致同步提示。
- **定位与回退**：确认本地主工作区未跟踪 `CLAUDE.md` 与 `AGENTS.md` 一致后即可按正常拉取处理；本次变更为纯新增软链（PR `#47`，合并提交 `2def0d3b1e`）。
