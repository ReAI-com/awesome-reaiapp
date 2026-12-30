"""Offline deployment tests. Real Git, SQLite, tar, file locks and Compose config, no remote host."""
import ast
import base64
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import activate

HERE = Path(__file__).resolve().parent


class Upgrade(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.base = Path(root.name).resolve()
        self.old = self.base / "releases/old"
        self.current = self.base / "current"
        self.data = self.base / "data"
        self.data.mkdir()
        self.db = sqlite3.connect(self.data / "workbench.sqlite")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE entities (kind TEXT, payload TEXT)")
        (self.old / "deploy").mkdir(parents=True)
        self.current.symlink_to(self.old)
        env_file = self.base / "runtime.env"
        env_file.write_text("WAINAO_OAUTH_DEVELOPMENT=false\n")
        (self.old / "deploy/.env").symlink_to(env_file)
        shutil.copy(HERE / "compose.yaml", self.old / "deploy")
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode="w:gz") as archive:
            archive.add(HERE / "compose.yaml", arcname="deploy/compose.yaml")
        self.payload = payload.getvalue()
        self.params = dict.fromkeys(("CONTAINER_NAME", "PUBLIC_URL", "NODE_IMAGE", "NPM_REGISTRY", "ALLOW_SITE_ADMINS"))
        self.params.update(REMOTE_BASE=str(self.base), DATA_MOUNT=str(self.data),
                           ENV_FILE=str(env_file), BIND_HOST="127.0.0.1")
        self.running = True
        self.directory = self.old
        self.actions = []
        self.failure = None
        self.real_command = activate.command

    def fake(self, *args, env=None):
        if args[:2] == ("docker", "inspect"):
            labels = {"com.docker.compose.project": "maoding", "com.docker.compose.service": "app",
                      "com.docker.compose.project.working_dir": str(self.directory / "deploy")}
            ports = {"4317/tcp": [{"HostIp": "127.0.0.1", "HostPort": "14317"}]}
            return json.dumps([{"Id": "instance", "Image": "old-image" if self.directory == self.old else "new-image",
                                "Config": {"Labels": labels}, "HostConfig": {"PortBindings": ports},
                                "State": {"Running": self.running, "ExitCode": 0, "Health": {"Status": "healthy"}},
                                "Mounts": [{"Type": "bind", "Source": str(self.data), "Destination": "/app/.data", "RW": True}]}])
        if args[:2] == ("docker", "compose"):
            self.assertEqual(args[2:4], ("-p", "maoding"))
            if "config" in args:
                return self.real_command(*args, env=env)
            if "build" in args:
                self.actions.append("build")
                if self.failure == "build":
                    raise RuntimeError("build")
            elif "up" in args:
                self.directory = Path(args[5]).parent.parent
                self.actions.append("rollback" if self.directory == self.old else "start")
                self.running = True
            else:
                self.fail("unexpected Compose command")
        elif args[:3] == ("docker", "image", "inspect"):
            return "new-image"
        elif args[:3] == ("docker", "image", "tag"):
            self.assertEqual(args[3], "old-image")
        elif args[:2] == ("docker", "stop"):
            self.actions.append("stop")
            self.running = False
        elif args[0] == "curl":
            self.assertEqual(self.current.resolve(), self.old)
            if args[-1].endswith("/healthz"):
                return '{"ok":true,"service":"maoding"}'
            if self.failure == "public" and self.directory != self.old:
                return "502"
            return "401" if args[-1].endswith("bootstrap") else "200"
        else:
            self.fail("unexpected command")

    def upgrade(self):
        mask = os.umask(0o077)
        try:
            with patch.object(activate, "command", self.fake), patch.object(activate.signal, "signal"), patch.object(activate, "report"):
                activate.deploy(self.params, "a" * 40, hashlib.sha256(self.payload).hexdigest(), base64.b64encode(self.payload))
        finally:
            os.umask(mask)

    def test_success_backs_up_sqlite_before_switch(self):
        self.upgrade()
        self.assertEqual(self.actions, ["build", "stop", "start"])
        self.assertEqual(self.current.resolve(), self.directory)
        backup = next((self.base / "backups").glob("*/data.tar"))
        with tarfile.open(backup) as archive:
            self.assertEqual(archive.extractfile("data/workbench.sqlite").read(), (self.data / "workbench.sqlite").read_bytes())
        self.assertIn(hashlib.sha256(backup.read_bytes()).hexdigest(), backup.with_suffix(".tar.sha256").read_text())

    def test_public_failure_restores_previous_image(self):
        self.failure = "public"
        with self.assertRaisesRegex(RuntimeError, "公网"):
            self.upgrade()
        self.assertEqual(self.actions, ["build", "stop", "start", "rollback"])
        self.assertEqual(self.current.resolve(), self.old)

    def test_backup_failure_restores_old_service(self):
        with patch.object(activate, "backup_data", side_effect=OSError("full disk")), self.assertRaises(OSError):
            self.upgrade()
        self.assertEqual(self.actions, ["build", "stop", "rollback"])
        self.assertEqual(self.current.resolve(), self.old)

    def test_build_failure_keeps_old_service(self):
        self.failure = "build"
        with self.assertRaisesRegex(RuntimeError, "build"):
            self.upgrade()
        self.assertEqual(self.actions, ["build"])
        self.assertTrue(self.running)

    def test_wrong_mount_busy_task_and_lock_fail_closed(self):
        with (self.base / ".deploy.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                self.upgrade()
        wrong = self.base / "other"
        wrong.mkdir()
        shutil.copy(self.data / "workbench.sqlite", wrong)
        self.params["DATA_MOUNT"] = str(wrong)
        with self.assertRaisesRegex(RuntimeError, "挂载"):
            self.upgrade()
        self.assertFalse(self.actions)
        self.params["DATA_MOUNT"] = str(self.data)
        self.db.execute("""INSERT INTO entities VALUES ('runs', '{"status":"running"}')""")
        self.db.commit()
        with self.assertRaisesRegex(RuntimeError, "Agent"):
            self.upgrade()
        self.assertNotIn("stop", self.actions)


class Launcher(unittest.TestCase):
    def test_only_clean_committed_whitelist_reaches_transport(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            repo = root / "repo"
            app = repo / "ai-employee-workbench"
            (app / "deploy").mkdir(parents=True)
            for filename in ("deploy-prod.sh", "activate.py", "compose.yaml"):
                shutil.copy(HERE / filename, app / "deploy")
            for file in ("Dockerfile", ".dockerignore", "package.json", "package-lock.json", "tsconfig.json",
                         "vite.config.ts", "index.html", "src/a.ts", "server/a.ts", "tests/a.ts", "shared/a.ts", "examples/a.md"):
                (app / file).parent.mkdir(exist_ok=True)
                (app / file).touch()
            (repo / ".gitignore").write_text(".env\n")
            (app / "src/.env").write_text("EXCLUDED")
            (root / "ssh").write_text('#!/bin/sh\ncat >"$HOME/received"\n')
            (root / "ssh").chmod(0o700)
            env = dict(os.environ, HOME=str(root), GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                       PATH=str(root) + os.pathsep + os.environ["PATH"], MAODING_DEPLOY_HOST="fixture",
                       MAODING_DEPLOY_CONFIG=str(root / "absent"))
            def run(*args, ok=True):
                result = subprocess.run(args, cwd=repo, env=env, capture_output=True)
                self.assertEqual(result.returncode == 0, ok, result.stderr.decode())
            run("git", "init", "-b", "main")
            run("git", "add", ".")
            run("git", "-c", "user.name=Tester", "-c", "user.email=test@example.org", "commit", "-m", "fixture")
            run("git", "remote", "add", "origin", str(repo))
            launch = ("bash", str(app / "deploy/deploy-prod.sh"))
            run(*launch, "--allow-dirty", ok=False)
            run(*launch)
            call = ast.parse((root / "received").read_text()).body[-1].value
            archive = base64.b64decode(ast.literal_eval(call.args[3]))
            with tarfile.open(fileobj=io.BytesIO(archive)) as data:
                self.assertIn("src/a.ts", data.getnames())
                self.assertNotIn("src/.env", data.getnames())
                self.assertNotIn("deploy/activate.py", data.getnames())
            (app / "src/local.ts").touch()
            run(*launch, ok=False)
            run("git", "add", ".")
            run(*launch, ok=False)


if __name__ == "__main__":
    unittest.main()
