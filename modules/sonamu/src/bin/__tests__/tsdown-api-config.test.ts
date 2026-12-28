import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);
const tsdownBinPath = requireFromHere.resolve("tsdown/run");
const apiConfigSourcePath = path.resolve(import.meta.dirname, "../../../tsdown.api.config.ts");
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((rootPath) => rm(rootPath, { recursive: true, force: true })),
  );
});

async function createTemporaryRoot(prefix: string): Promise<string> {
  const rootPath = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  temporaryRoots.push(rootPath);
  return rootPath;
}

describe("기본 API tsdown 설정", () => {
  it("설정 파일이 프로젝트 밖에 있어도 프로젝트의 tsconfig와 package.json을 기준으로 빌드한다", async () => {
    const directoryWithoutTsconfig = await createTemporaryRoot("sonamu-tsdown-config-");
    const configPath = path.join(directoryWithoutTsconfig, "tsdown.api.config.ts");
    await copyFile(apiConfigSourcePath, configPath);

    const projectRoot = await createTemporaryRoot("sonamu-tsdown-project-");
    await mkdir(path.join(projectRoot, "src"));
    await writeFile(
      path.join(projectRoot, "package.json"),
      JSON.stringify({ name: "tsdown-api-config-fixture", type: "module" }),
    );
    await writeFile(
      path.join(projectRoot, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "esnext",
          module: "esnext",
          moduleResolution: "bundler",
          experimentalDecorators: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    await writeFile(
      path.join(projectRoot, "src/sample.ts"),
      [
        "function mark() {",
        "  return (_target: object, _propertyKey: string) => {};",
        "}",
        "",
        "export class Sample {",
        "  @mark()",
        "  run(): string {",
        '    return "ok";',
        "  }",
        "}",
        "",
      ].join("\n"),
    );

    await execFileAsync(process.execPath, [tsdownBinPath, "--config", configPath], {
      cwd: projectRoot,
    });

    const outputPathForModulePackage = path.join(projectRoot, "dist/sample.js");
    const output = await readFile(outputPathForModulePackage, "utf8");
    const untransformedDecorator = /^\s*@mark\(/m;
    expect(output).not.toMatch(untransformedDecorator);

    const { Sample } = await import(outputPathForModulePackage);
    expect(new Sample().run()).toBe("ok");
  }, 60_000);
});
