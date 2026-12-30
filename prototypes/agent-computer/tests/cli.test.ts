import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("adopt 在写入前拒绝非私有目录和软链接，不修改已有目录权限", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-cli-"));
  try {
    const target = join(root, "existing");
    const link = join(root, "alias");
    await mkdir(target);
    await chmod(target, 0o755);
    await symlink(target, link);
    for (const home of [link, target]) {
      const command = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "adopt"], {
        env: { ...process.env, AGENT_COMPUTER_HOME: home, AGENT_COMPUTER_ALLOW: join(root, "exports") },
        stdout: "pipe", stderr: "pipe",
      });
      expect(await command.exited).toBe(1);
      expect(await new Response(command.stderr).text()).toContain("私有目录");
      expect((await stat(target)).mode & 0o777).toBe(0o755);
      expect(await readdir(target)).toEqual([]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
