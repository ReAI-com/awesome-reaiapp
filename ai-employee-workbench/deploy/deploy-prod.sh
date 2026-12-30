#!/usr/bin/env bash
# Upgrade the existing single-instance deployment on the compute node.
set -euo pipefail
umask 077
[[ $# == 0 ]] || { echo "不接受额外参数，发布只允许干净的 main 版本" >&2; exit 1; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "$here/../.."
[[ -z "$(git status --porcelain --untracked-files=normal)" ]] || { echo "工作区不干净，停止发布" >&2; exit 1; }
commit=$(git rev-parse --verify HEAD)
remote=origin
if git remote get-url upstream >/dev/null 2>&1; then remote=upstream; fi
main=$(git ls-remote --exit-code "$remote" refs/heads/main | cut -f1)
[[ "$commit" == "$main" ]] || { echo "HEAD 并非远端 main 当前提交" >&2; exit 1; }

config=${MAODING_DEPLOY_CONFIG:-"$HOME/.config/maoding/deploy.env"}
if [[ -f "$config" ]]; then
  python3 - "$config" <<'PY'
import os, sys
info = os.stat(sys.argv[1])
if info.st_uid != os.getuid() or info.st_mode & 0o077:
    sys.exit("发布配置须由当前用户持有，权限设为 600")
PY
  set -a
  # shellcheck disable=SC1090
  source "$config"
  set +a
fi
: "${MAODING_DEPLOY_HOST:?缺少计算节点 SSH 目标}"
[[ "$MAODING_DEPLOY_HOST" != -* ]] || exit 1
work=$(mktemp -d)
trap 'rm -f "$work/source.tar.gz" "$work/activate.py"; rmdir "$work"' EXIT
git archive --format=tar.gz --output="$work/source.tar.gz" "$commit:ai-employee-workbench" \
  Dockerfile .dockerignore package.json package-lock.json tsconfig.json vite.config.ts index.html \
  src server shared tests examples deploy/compose.yaml

# Generate one complete, private stdin script. No deployment values appear in SSH arguments.
python3 - "$commit" "$work/source.tar.gz" >"$work/activate.py" <<'PY'
import base64, hashlib, os, pathlib, subprocess, sys, tarfile
commit, filename = sys.argv[1:]
with tarfile.open(filename) as archive:
    for member in archive:
        path = pathlib.PurePosixPath(member.name)
        if path.is_absolute() or ".." in path.parts or not (member.isdir() or member.isfile()):
            sys.exit("源码归档中存在越界路径或链接")
        if len(path.parts) > 1 and (any(part.startswith(".") for part in path.parts)
                or member.isfile() and path.suffix not in {".ts", ".tsx", ".css", ".csv", ".md", ".mjs", ".json", ".yaml"}):
            sys.exit("源码归档包含未批准的文件类型")
config = {key: os.environ.get("MAODING_" + key) for key in (
    "REMOTE_BASE", "BIND_HOST", "ENV_FILE", "DATA_MOUNT", "CONTAINER_NAME",
    "PUBLIC_URL", "NODE_IMAGE", "NPM_REGISTRY", "ALLOW_SITE_ADMINS")}
data = pathlib.Path(filename).read_bytes()
print(subprocess.check_output(["git", "show", commit + ":ai-employee-workbench/deploy/activate.py"]).decode())
print("deploy(%r, %r, %r, %r)" % (config, commit, hashlib.sha256(data).hexdigest(), base64.b64encode(data)))
PY
ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes \
  "$MAODING_DEPLOY_HOST" sudo -n python3 - <"$work/activate.py"
