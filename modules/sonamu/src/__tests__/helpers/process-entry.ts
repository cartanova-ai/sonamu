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

export function startProcessFromBuiltProject(): Promise<() => Promise<void>> {
  return startProcessFromProject("dist/sonamu.config.js", "dist/index.js");
}

export function startProcessFromSourceProject(): Promise<() => Promise<void>> {
  return startProcessFromProject("src/sonamu.config.ts", "src/index.ts");
}

async function startProcessFromProject(
  configPath: string,
  entryPath: string,
): Promise<() => Promise<void>> {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "sonamu-project-"));
  await mkdir(path.dirname(path.join(projectRoot, configPath)));
  await writeFile(path.join(projectRoot, configPath), "export default {};\n");
  const restoreEntryPath = startProcessFrom(path.join(projectRoot, entryPath));
  return async () => {
    restoreEntryPath();
    await rm(projectRoot, { recursive: true, force: true });
  };
}
