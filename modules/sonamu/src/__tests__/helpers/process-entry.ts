import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function startProcessFrom(entryPath: string): () => void {
  const originalEntryPath = process.argv[1];
  process.argv[1] = entryPath;
  return () => {
    process.argv[1] = originalEntryPath;
  };
}

export async function startProcessFromBuiltProject(): Promise<() => Promise<void>> {
  const builtProjectRoot = await mkdtemp(path.join(os.tmpdir(), "sonamu-built-project-"));
  await mkdir(path.join(builtProjectRoot, "dist"));
  await writeFile(path.join(builtProjectRoot, "dist/sonamu.config.js"), "export default {};\n");
  const restoreEntryPath = startProcessFrom(path.join(builtProjectRoot, "dist/index.js"));
  return async () => {
    restoreEntryPath();
    await rm(builtProjectRoot, { recursive: true, force: true });
  };
}
