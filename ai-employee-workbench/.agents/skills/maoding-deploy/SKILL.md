---
name: maoding-deploy
description: 铆钉 · AI 员工工作台 (maoding.reai.com) 生产发布规范。涵盖 TLS 入口与边缘计算节点拆分架构、参数化 Compose 配置与标准发布流程，严禁将容器部署回 TLS 入口主机或把私密运维地址写入公开仓库。
---

# 铆钉生产发布 Skill（`maoding.reai.com`）

## 架构约定（TLS 入口与边缘计算分离）

- **反向代理入口层**：Nginx 负责 HTTPS 证书与反代入口，通过加密内网隧道将请求转发至实际计算节点的 `14317` 端口。**严禁在 TLS 入口主机上直接部署或重启应用容器**。
- **应用计算节点**：实际容器通过参数化 `deploy/compose.yaml` 部署，仅在加密内网绑定地址 `${MAODING_BIND_HOST}:14317:4317` 暴露服务，数据卷通过 `${MAODING_DATA_MOUNT}` 挂载，不暴露公网端口。
- **公开仓库脱敏底线**：由于本仓库为公开仓，真实部署主机别名、内网 IP、远端绝对路径与 `.env` 文件路径统一配置在本地操作员文件 `~/.config/maoding/deploy.env`（`chmod 600`），禁止写入 Git。

## 标准发布步骤

1. 确认改动已通过 PR 合入 `main`，且本机 `~/.config/maoding/deploy.env` 已配置好 `MAODING_DEPLOY_HOST`、`MAODING_BIND_HOST`、`MAODING_REMOTE_BASE`、`MAODING_DATA_MOUNT`、`MAODING_ENV_FILE`。
2. 在干净 `main` 检出下执行：
   `bash ai-employee-workbench/deploy/deploy-prod.sh`
3. 发布前如修改了公开仓文件，必须通过本地泄露门禁校验：
   `bun scripts/public-gate-tracked.ts --allow scripts/public-gate.allow.json --allow scripts/public-gate.local-allow.json`
