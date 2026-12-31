import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { type SonamuConfig } from "../../api/config";
import { Sonamu } from "../../api/sonamu";
import { Template__sd } from "../../template/implementations/sd.template";
import { TemplateManager } from "../../template/template-manager";
import { type AbsolutePath } from "../../utils/path-utils";
import * as processUtils from "../../utils/process-utils";
import { isLastChangedByMe } from "../file-tracking";
import { Syncer } from "../syncer";

const testConfig = {
  api: { dir: "api", route: { prefix: "/api" } },
  i18n: { defaultLocale: "ko", supportedLocales: ["ko"] },
  sync: { targets: ["web"] },
  database: {},
  server: {
    apiConfig: {
      contextProvider: (defaultContext) => defaultContext,
      guardHandler: () => undefined,
    },
  },
} satisfies SonamuConfig;

const sonamuSnapshot = Sonamu.captureTestingSnapshot();
const registeredTemplates = TemplateManager.getAllKeys().map((key) => TemplateManager.get(key));
const templateManagerWasAutoloaded = TemplateManager.isAutoloaded;
let appRootPath: string;

beforeEach(async () => {
  appRootPath = await mkdtemp(path.join(os.tmpdir(), "sonamu-sync-lint-"));
  await mkdir(path.join(appRootPath, "api/src/i18n"), { recursive: true });
  // SAFETY: mkdtemp가 os.tmpdir() 아래의 절대 경로를 돌려준다.
  Sonamu.apiRootPath = path.join(appRootPath, "api") as AbsolutePath;
  Sonamu.config = testConfig;
  Sonamu.syncer = new Syncer();
  TemplateManager.reset();
  TemplateManager.register(new Template__sd());
  // 테스트 환경에서는 oxlint를 건너뛰므로 개발 환경으로 두고, 임시 파일은 임시 디렉터리에 만들게 합니다.
  vi.stubEnv("NODE_ENV", "development");
  vi.spyOn(process, "cwd").mockReturnValue(appRootPath);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Sonamu.restoreTestingSnapshot(sonamuSnapshot);
  TemplateManager.reset();
  TemplateManager.registerAll(registeredTemplates);
  TemplateManager.isAutoloaded = templateManagerWasAutoloaded;
  await rm(appRootPath, { recursive: true, force: true });
});

it("파일을 모두 쓴 뒤에 oxlint를 한 번만 띄우고, 고친 파일도 우리가 쓴 것으로 등록한다", async () => {
  // SAFETY: appRootPath가 절대 경로이므로 그 아래 경로도 절대 경로다.
  const webLocalePath = path.join(appRootPath, "web/src/i18n/ko.ts") as AbsolutePath;
  const generatedPaths = [
    webLocalePath,
    path.join(appRootPath, "api/src/i18n/sd.generated.ts"),
    path.join(appRootPath, "web/src/i18n/sd.generated.ts"),
  ];
  // SAFETY: appRootPath가 절대 경로이므로 그 아래 경로도 절대 경로다.
  const apiLocalePath = path.join(appRootPath, "api/src/i18n/ko.ts") as AbsolutePath;
  await writeFile(apiLocalePath, `let greeting = "안녕";\nexport default { greeting };\n`);

  const execute = vi.spyOn(processUtils, "execute").mockImplementation(async (_bin, args) => {
    expect(generatedPaths.filter((filePath) => !existsSync(filePath))).toEqual([]);
    const tmpFiles = args.filter((arg) => arg.endsWith(".ts"));
    await Promise.all(
      tmpFiles.map(async (tmpFile) => {
        const code = await readFile(tmpFile, "utf-8");
        await writeFile(tmpFile, code.replace("let greeting", "const greeting"));
      }),
    );
    return "";
  });

  await Sonamu.syncer.doSyncActions([apiLocalePath]);

  expect(execute).toHaveBeenCalledTimes(1);
  expect(await readFile(webLocalePath, "utf-8")).toContain('const greeting = "안녕"');
  await expect(isLastChangedByMe(webLocalePath)).resolves.toBe(true);
});

it("뒤 단계가 실패해도 앞 단계가 쓴 파일은 린트한다", async () => {
  // SAFETY: appRootPath가 절대 경로이므로 그 아래 경로도 절대 경로다.
  const apiLocalePath = path.join(appRootPath, "api/src/i18n/ko.ts") as AbsolutePath;
  // SAFETY: appRootPath가 절대 경로이므로 그 아래 경로도 절대 경로다.
  const modelPath = path.join(
    appRootPath,
    "api/src/application/post/post.model.ts",
  ) as AbsolutePath;
  await writeFile(apiLocalePath, "export default {};\n");
  vi.spyOn(Sonamu.syncer, "handleImplementationChanges").mockResolvedValue([]);
  vi.spyOn(Sonamu.syncer, "handleHttpValidatorRelatedChanges").mockRejectedValue(
    new Error("모델을 불러오지 못함"),
  );
  const execute = vi.spyOn(processUtils, "execute").mockResolvedValue("");

  await expect(Sonamu.syncer.doSyncActions([apiLocalePath, modelPath])).rejects.toThrow(
    "모델을 불러오지 못함",
  );

  expect(execute).toHaveBeenCalledTimes(1);
});
