#!/usr/bin/env bash
set -euo pipefail

# 铆钉 Maoding 生产发布脚本（参数化双机分离部署：TLS 入口与边缘计算节点解耦）
# 部署目标、隧道绑定地址、宿主机路径与远端 env 文件路径一律从本地配置文件读取，不写入公开仓库。

ALLOW_DIRTY=false
for arg in "$@"; do
  case "$arg" in
    --allow-dirty) ALLOW_DIRTY=true ;;
    *)
      echo "未知参数: $arg" >&2
      echo "用法: bash ai-employee-workbench/deploy/deploy-prod.sh [--allow-dirty]" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$APP_DIR/.." && pwd)"

DEPLOY_CONFIG="${MAODING_DEPLOY_CONFIG:-$HOME/.config/maoding/deploy.env}"
if [ -f "$DEPLOY_CONFIG" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$DEPLOY_CONFIG"
  set +a
fi

: "${MAODING_DEPLOY_HOST:?缺少 MAODING_DEPLOY_HOST，请在 $DEPLOY_CONFIG 中配置}"
: "${MAODING_BIND_HOST:?缺少 MAODING_BIND_HOST，请在 $DEPLOY_CONFIG 中配置}"
: "${MAODING_REMOTE_BASE:?缺少 MAODING_REMOTE_BASE，请在 $DEPLOY_CONFIG 中配置}"
: "${MAODING_ENV_FILE:?缺少 MAODING_ENV_FILE，请在 $DEPLOY_CONFIG 中配置}"

MAODING_DATA_MOUNT="${MAODING_DATA_MOUNT:-data}"
MAODING_NODE_IMAGE="${MAODING_NODE_IMAGE:-node:22}"
MAODING_NPM_REGISTRY="${MAODING_NPM_REGISTRY:-}"
MAODING_PUBLIC_URL="${MAODING_PUBLIC_URL:-https://maoding.reai.com}"
MAODING_ALLOW_SITE_ADMINS="${MAODING_ALLOW_SITE_ADMINS:-false}"
MAODING_CONTAINER_NAME="${MAODING_CONTAINER_NAME:-maoding-app-1}"

cd "$REPO_ROOT"
if [ "$ALLOW_DIRTY" != "true" ]; then
  if [ -n "$(git status --porcelain)" ]; then
    echo "错误：当前工作区存在未提交改动，请先合入 main 后从干净检出发布（或传入 --allow-dirty）。" >&2
    exit 1
  fi
  REMOTE_BASE_REF="origin/main"
  if git remote get-url upstream >/dev/null 2>&1; then
    git fetch upstream main --quiet
    REMOTE_BASE_REF="upstream/main"
  else
    git fetch origin main --quiet
  fi
  LOCAL_SHA="$(git rev-parse HEAD)"
  TARGET_SHA="$(git rev-parse "$REMOTE_BASE_REF")"
  if [ "$LOCAL_SHA" != "$TARGET_SHA" ]; then
    echo "错误：当前 HEAD ($LOCAL_SHA) 与 $REMOTE_BASE_REF ($TARGET_SHA) 不一致，拒绝发布。" >&2
    exit 1
  fi
fi

SHORT_SHA="$(git rev-parse --short HEAD)"
RELEASE_TAG="git-${SHORT_SHA}"
RELEASE_DIR="$MAODING_REMOTE_BASE/releases/$RELEASE_TAG"
PUBLIC_HOST="$(node -e "console.log(new URL(process.argv[1]).host)" "$MAODING_PUBLIC_URL")"

echo "==> [1/4] 同步白名单源码到目标计算节点 ($RELEASE_DIR)"
ssh -o ConnectTimeout=10 "$MAODING_DEPLOY_HOST" \
  "sudo mkdir -p '$RELEASE_DIR' && sudo test -f '$MAODING_ENV_FILE'"

rsync -az --delete --rsync-path="sudo rsync" \
  --include='/Dockerfile' \
  --include='/.dockerignore' \
  --include='/package.json' \
  --include='/package-lock.json' \
  --include='/tsconfig.json' \
  --include='/vite.config.ts' \
  --include='/index.html' \
  --include='/src/***' \
  --include='/server/***' \
  --include='/shared/***' \
  --include='/tests/***' \
  --include='/examples/***' \
  --include='/deploy/***' \
  --exclude='*' \
  "$APP_DIR/" "$MAODING_DEPLOY_HOST:$RELEASE_DIR/"

echo "==> [2/4] 链接运行期 .env 并执行 Docker Compose 构建"
ssh -o ConnectTimeout=10 "$MAODING_DEPLOY_HOST" "
set -euo pipefail
sudo ln -sfn '$MAODING_ENV_FILE' '$RELEASE_DIR/deploy/.env'
sudo env \
  MAODING_RELEASE='$RELEASE_TAG' \
  MAODING_CONTAINER_NAME='$MAODING_CONTAINER_NAME' \
  MAODING_BIND_HOST='$MAODING_BIND_HOST' \
  MAODING_DATA_MOUNT='$MAODING_DATA_MOUNT' \
  MAODING_NODE_IMAGE='$MAODING_NODE_IMAGE' \
  MAODING_NPM_REGISTRY='$MAODING_NPM_REGISTRY' \
  MAODING_PUBLIC_URL='$MAODING_PUBLIC_URL' \
  WAINAO_ALLOW_SITE_ADMINS='$MAODING_ALLOW_SITE_ADMINS' \
  docker compose --project-directory '$RELEASE_DIR' -f '$RELEASE_DIR/deploy/compose.yaml' --env-file '$RELEASE_DIR/deploy/.env' build app
"

echo "==> [3/4] 启动新版容器并原子切换 current 软链"
ssh -o ConnectTimeout=10 "$MAODING_DEPLOY_HOST" "
set -euo pipefail
sudo docker rm -f '$MAODING_CONTAINER_NAME' >/dev/null 2>&1 || true
sudo env \
  MAODING_RELEASE='$RELEASE_TAG' \
  MAODING_CONTAINER_NAME='$MAODING_CONTAINER_NAME' \
  MAODING_BIND_HOST='$MAODING_BIND_HOST' \
  MAODING_DATA_MOUNT='$MAODING_DATA_MOUNT' \
  MAODING_NODE_IMAGE='$MAODING_NODE_IMAGE' \
  MAODING_NPM_REGISTRY='$MAODING_NPM_REGISTRY' \
  MAODING_PUBLIC_URL='$MAODING_PUBLIC_URL' \
  WAINAO_ALLOW_SITE_ADMINS='$MAODING_ALLOW_SITE_ADMINS' \
  docker compose --project-directory '$RELEASE_DIR' -f '$RELEASE_DIR/deploy/compose.yaml' --env-file '$RELEASE_DIR/deploy/.env' up -d --no-build --force-recreate app
sudo ln -sfn '$RELEASE_DIR' '$MAODING_REMOTE_BASE/current'
"

echo "==> [4/4] 内网隧道与公网健康检查"
ssh -o ConnectTimeout=10 "$MAODING_DEPLOY_HOST" "
set -euo pipefail
for i in \$(seq 1 30); do
  if curl -fsS --max-time 3 -H 'Host: $PUBLIC_HOST' 'http://$MAODING_BIND_HOST:14317/healthz' >/dev/null; then
    echo '内网 /healthz -> 200 OK'
    exit 0
  fi
  sleep 1
done
sudo docker logs --tail 30 '$MAODING_CONTAINER_NAME' >&2
exit 1
"

ROOT_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$MAODING_PUBLIC_URL/")"
echo "公网 HTTPS 验证: $MAODING_PUBLIC_URL/ -> $ROOT_CODE"
if [ "$ROOT_CODE" != "200" ]; then
  echo "错误：公网验证失败（期望 200，实际 $ROOT_CODE）。" >&2
  exit 1
fi
echo "✅ 铆钉生产发布完成：$MAODING_PUBLIC_URL ($RELEASE_TAG)"
