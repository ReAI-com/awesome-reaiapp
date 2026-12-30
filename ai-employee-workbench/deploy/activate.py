"""Single-instance upgrade. The launcher sends this file and its inputs over SSH stdin."""
import base64
import fcntl
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import tarfile
import time


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def report(*args):
    # A broken SSH output pipe must not interrupt recovery.
    try:
        print(*args, flush=True)
    except OSError:
        pass


def command(*args, env=None):
    return subprocess.check_output(args, env=env, stdin=subprocess.DEVNULL, text=True).strip()


def backup_data(data, folder):
    # The only writer has stopped. Keep the database, any WAL, uploads and vault together.
    dest = folder / "data.tar"
    with tarfile.open(dest, "x") as archive:
        archive.add(data, arcname="data")
    with dest.open("rb") as stream:
        digest = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    (folder / "data.tar.sha256").write_text(digest.hexdigest() + "  data.tar\n")
    with tarfile.open(dest) as archive:
        require(archive.getmember("data/workbench.sqlite").size > 0, "备份缺少数据库")


def deploy(config, commit, checksum, encoded):
    os.umask(0o077)
    for key in ("REMOTE_BASE", "ENV_FILE", "DATA_MOUNT"):
        require(config[key] and Path(config[key]).is_absolute(), "需要明确的远端绝对路径 " + key)
    base, env_file, data = (Path(config[k]).resolve(strict=True) for k in ("REMOTE_BASE", "ENV_FILE", "DATA_MOUNT"))
    require(base.is_dir() and data.is_dir() and data != base and data not in base.parents, "数据目录与发布目录冲突")
    require(env_file.is_file() and (data / "workbench.sqlite").is_file(), "配置或既有工作台数据缺失")
    with (base / ".deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        activate(base, data, env_file, config, commit, checksum, encoded)


def activate(base, data, env_file, config, commit, checksum, encoded):
    name = config["CONTAINER_NAME"] or "maoding-app-1"
    public = (config["PUBLIC_URL"] or "https://maoding.reai.com").rstrip("/")
    bind = config["BIND_HOST"]
    ip = ipaddress.IPv4Address(bind)
    require(public == "https://maoding.reai.com" and not ip.is_unspecified and not ip.is_global and not ip.is_multicast,
            "公网入口或绑定地址不符")
    current = base / "current"
    old = current.resolve(strict=True)
    require(current.is_symlink() and old.parent == base / "releases", "current 未指向既有发布目录")
    require((old / "deploy/.env").samefile(env_file), "运行配置与指定文件不一致")
    tag = "git-" + commit[:12] + "-" + str(time.time_ns())
    release = base / "releases" / tag
    folder = base / "backups" / tag
    shared = dict(os.environ, MAODING_BIND_HOST=bind, MAODING_DATA_MOUNT=str(data),
                  MAODING_PUBLIC_URL=public, MAODING_CONTAINER_NAME=name,
                  MAODING_NODE_IMAGE=config["NODE_IMAGE"] or "node:22",
                  MAODING_NPM_REGISTRY=config["NPM_REGISTRY"] or "",
                  WAINAO_ALLOW_SITE_ADMINS=config["ALLOW_SITE_ADMINS"] or "false")

    def compose(directory, version, *args):
        return command("docker", "compose", "-p", "maoding", "-f", str(directory / "deploy/compose.yaml"),
                       "--env-file", str(directory / "deploy/.env"), *args, env=dict(shared, MAODING_RELEASE=version))

    def inspect():
        return json.loads(command("docker", "inspect", "--type", "container", name))[0]

    def validate(container, directory):
        labels = container["Config"]["Labels"]
        mounts = [(m["Type"], m["Source"], m["Destination"], m["RW"]) for m in container["Mounts"]]
        ports = container["HostConfig"]["PortBindings"]
        require(labels.get("com.docker.compose.project") == "maoding" and labels.get("com.docker.compose.service") == "app"
                and Path(labels["com.docker.compose.project.working_dir"]).resolve() in (directory, directory / "deploy"),
                "容器所属项目、服务或工作目录不匹配")
        require(mounts == [("bind", str(data), "/app/.data", True)], "运行容器的数据挂载不匹配")
        require(ports == {"4317/tcp": [{"HostIp": bind, "HostPort": "14317"}]}, "运行容器的绑定地址或端口不匹配")

    def preflight(directory, version):
        # Do not print the resolved Compose model, which contains credentials.
        model = json.loads(compose(directory, version, "config", "--format", "json"))
        app = model["services"]["app"]
        require(model["name"] == "maoding" and app["container_name"] == name
                and app["image"] == "maoding:" + version, "Compose 项目、容器或镜像不匹配")
        mounts, ports = app["volumes"], app["ports"]
        require(len(mounts) == 1 and mounts[0]["type"] == "bind" and mounts[0]["source"] == str(data)
                and mounts[0]["target"] == "/app/.data" and not mounts[0].get("read_only"), "Compose 挂载不一致")
        require(len(ports) == 1 and ports[0]["host_ip"] == bind and str(ports[0]["published"]) == "14317"
                and str(ports[0]["target"]) == "4317", "Compose 端口不一致")

    def healthy(directory, image_id):
        for _ in range(45):
            running = inspect()
            validate(running, directory)
            require(running["Image"] == image_id, "启动的镜像与指定版本不一致")
            if running["State"]["Health"]["Status"] == "healthy":
                break
            time.sleep(2)
        else:
            raise RuntimeError("容器健康检查超时")
        for url in ("http://" + bind + ":14317", public):
            body = command("curl", "-fsS", "--max-time", "10", "-H", "Host: maoding.reai.com", url + "/healthz")
            require(json.loads(body) == {"ok": True, "service": "maoding"}, "健康检查返回的服务身份不符")
        for path, status in (("/", "200"), ("/api/bootstrap", "401")):
            code = command("curl", "-sS", "--max-time", "10", "-o", os.devnull, "-w", "%{http_code}", public + path)
            require(code == status, "公网首页或匿名鉴权检查失败")

    previous = inspect()
    validate(previous, old)
    require(previous["State"]["Running"] and previous["State"]["Health"]["Status"] == "healthy", "旧实例未健康运行")
    rollback = "rollback-" + tag
    preflight(old, rollback)
    payload = base64.b64decode(encoded, validate=True)
    require(hashlib.sha256(payload).hexdigest() == checksum, "源码归档校验失败")
    release.mkdir()
    with tarfile.open(fileobj=io.BytesIO(payload)) as archive:
        for member in archive:
            path = Path(member.name)
            require(not path.is_absolute() and ".." not in path.parts and (member.isfile() or member.isdir()), "归档成员不安全")
        archive.extractall(release)
    (release / "deploy/.env").symlink_to(env_file)
    preflight(release, tag)
    report("构建新版镜像，旧实例继续服务")
    compose(release, tag, "build", "app")
    image = command("docker", "image", "inspect", "--format", "{{.Id}}", "maoding:" + tag)
    require(image and inspect()["Id"] == previous["Id"] and current.resolve() == old, "构建期间运行版本发生变化")
    folder.mkdir(parents=True)
    shutil.copyfile(env_file, folder / "runtime.env")
    (folder / "previous.json").write_text(json.dumps({"release": str(old), "image": previous["Image"], "tag": rollback}))
    command("docker", "image", "tag", previous["Image"], "maoding:" + rollback)
    db = sqlite3.connect((data / "workbench.sqlite").as_uri() + "?mode=ro", uri=True)
    try:
        active = db.execute("""SELECT 1 FROM entities WHERE kind='runs'
            AND json_extract(payload,'$.status') IN ('running','queued') LIMIT 1""").fetchone()
    finally:
        db.close()
    require(not active, "仍有 Agent 任务执行或排队，停止部署")

    def interrupted(*_):
        raise InterruptedError("发布被中断")

    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, interrupted)
    pending = base / (".current-" + tag)
    report("开始单实例维护窗口，停止旧实例并备份数据")
    try:
        command("docker", "stop", "--time", "30", previous["Id"])
        stopped = inspect()
        require(stopped["Id"] == previous["Id"] and not stopped["State"]["Running"]
                and stopped["State"]["ExitCode"] == 0, "旧实例未正常停止")
        backup_data(data, folder)
        compose(release, tag, "up", "-d", "--no-build", "--no-deps", "app")
        healthy(release, image)
        require(current.resolve() == old, "current 已被其他操作更改")
        pending.symlink_to(release)
        os.replace(pending, current)
    except BaseException:
        for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, signal.SIG_IGN)
        if current.resolve() == release:
            pending.symlink_to(old)
            os.replace(pending, current)
        report("发布失败，恢复上一版镜像并复检，保留现有业务数据")
        compose(old, rollback, "up", "-d", "--no-build", "--no-deps", "app")
        healthy(old, previous["Image"])
        report("上一版恢复并通过健康检查")
        raise
    report("已发布并通过容器、内网和公网检查", commit)
