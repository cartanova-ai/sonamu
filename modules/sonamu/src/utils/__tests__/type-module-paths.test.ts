import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findTypeModulePaths } from "../type-module-paths";

describe("findTypeModulePaths", () => {
  let apiRootPath: string;

  beforeEach(async () => {
    apiRootPath = await mkdtemp(path.join(os.tmpdir(), "sonamu-type-module-paths-"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(apiRootPath, { recursive: true });
  });

  it.each([
    { nodeEnv: "test", directory: "src", extension: "ts" },
    { nodeEnv: "production", directory: "dist", extension: "js" },
  ])(
    "$directory에서 타입 모듈을 찾고 validator registry는 제외한다",
    async ({ nodeEnv, directory, extension }) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      const applicationPath = path.join(apiRootPath, directory, "application");
      await mkdir(path.join(applicationPath, "post"), { recursive: true });
      const typeModules = [`post/post.types.${extension}`, `sonamu.generated.${extension}`];
      await Promise.all(
        [...typeModules, `sonamu.validators.generated.${extension}`].map((fileName) =>
          writeFile(path.join(applicationPath, fileName), ""),
        ),
      );

      await expect(findTypeModulePaths(apiRootPath)).resolves.toEqual(
        typeModules.map((fileName) => path.join(applicationPath, fileName)),
      );
    },
  );
});
