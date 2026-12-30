import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Read only public source metadata, never a developer's submission identity.
const root = join(import.meta.dir, "..", "plugins");
const plugins = readdirSync(root).filter(name => existsSync(join(root, name, "app.manifest.json")));

describe("plugin release metadata", () => {
  for (const name of plugins) {
    test(name, () => {
      const read = (file: string) => readFileSync(join(root, name, file), "utf8");
      const { appId, version } = JSON.parse(read("app.manifest.json"));
      const pkg = JSON.parse(read("package.json"));
      expect(pkg.version).toBe(version);
      expect(pkg.scripts.pack).toContain(`-${version}.reaiapp`);
      const example = "submission.identity.example.json";
      if (existsSync(join(root, name, example))) {
        expect(JSON.parse(read(example))).toMatchObject({ appId, version });
      }
      const sections = read("CHANGELOG.md").split(/^##[ \t]+/m).slice(1);
      const current = sections.filter(section => section.split(/\s/)[0] === version);
      expect(current).toHaveLength(1);
      expect(current[0].split("\n").slice(1).some(line => line.trim() && !line.startsWith("#"))).toBe(true);
    });
  }
});
