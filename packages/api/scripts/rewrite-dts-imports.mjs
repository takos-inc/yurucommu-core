import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// npm records file permissions in the packed API. Finalize only the regular,
// unshared outputs of this clean build, regardless of the caller's umask.
async function finishGeneratedFiles(dir) {
  if (!(await lstat(dir)).isDirectory()) {
    throw new Error("Expected a real API output directory");
  }
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await finishGeneratedFiles(path);
      continue;
    }
    if (!entry.isFile()) throw new Error("Unexpected link in API output");
    const declaration = entry.name.endsWith(".d.ts");
    const mode = declaration ? constants.O_RDWR : constants.O_RDONLY;
    const handle = await open(path, mode | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error("Expected an unshared API output file");
      }
      if (declaration) {
        const source = await handle.readFile("utf8");
        const rewritten = source.replace(/\.ts(["'])/g, ".js$1");
        if (source !== rewritten) {
          // Every replacement preserves byte length. Write from the start of
          // the checked file descriptor instead of reopening a pathname.
          const bytes = Buffer.from(rewritten);
          const written = await handle.write(bytes, 0, bytes.length, 0);
          if (
            written.bytesWritten !== stat.size ||
            bytes.length !== stat.size
          ) {
            throw new Error("Incomplete API declaration rewrite");
          }
        }
      }
      await handle.chmod(0o644);
    } finally {
      await handle.close();
    }
  }
}

await finishGeneratedFiles(fileURLToPath(new URL("../dist", import.meta.url)));
