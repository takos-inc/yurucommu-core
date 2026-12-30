import { expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("generated API files have stable package modes and declarations without modifying shared files", async () => {
  const root = await mkdtemp(join(tmpdir(), "api-finish-"));
  try {
    const script = join(root, "scripts", "rewrite-dts-imports.mjs");
    const dist = join(root, "dist");
    await mkdir(join(root, "scripts"));
    await copyFile(
      new URL(
        "../packages/api/scripts/rewrite-dts-imports.mjs",
        import.meta.url,
      ),
      script,
    );
    const run = () =>
      Bun.spawnSync([process.execPath, script], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
    const outside = join(root, "private.d.ts");
    const original = 'export * from "./internal.ts";\n';
    await writeFile(outside, original, { mode: 0o600 });
    if (process.platform !== "win32") {
      await symlink(".", dist, "dir");
      expect(run().exitCode).not.toBe(0);
      await rm(dist);
    }
    await mkdir(join(dist, "types"), { recursive: true });
    const types = join(dist, "types", "index.d.ts");
    const bundle = join(dist, "index.js");
    await writeFile(types, original);
    await writeFile(bundle, "export {};\n");
    for (const file of [bundle, types]) await chmod(file, 0o600);
    for (let attempt = 0; attempt < 2; attempt++)
      expect(run().exitCode).toBe(0);
    expect(await readFile(types, "utf8")).toBe(
      'export * from "./internal.js";\n',
    );
    expect(await readFile(bundle, "utf8")).toBe("export {};\n");
    if (process.platform !== "win32") {
      for (const file of [bundle, types])
        expect((await stat(file)).mode & 0o777).toBe(0o644);
      const path = join(dist, "shared.d.ts");
      await link(outside, path);
      expect(run().exitCode).not.toBe(0);
      await rm(path);
      await symlink(outside, path);
      expect(run().exitCode).not.toBe(0);
      expect((await stat(outside)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(outside, "utf8")).toBe(original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
