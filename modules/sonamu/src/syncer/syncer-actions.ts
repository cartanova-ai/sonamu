import assert from "assert";
import path, { dirname } from "path";

import chalk from "chalk";
import { unique } from "radashi";

import { Sonamu } from "../api/sonamu";
import { formatCode, runOxfmt, runOxlint } from "../code-formatting";
import { type EntityNamesRecord } from "../entity/entity-manager";
import { AlreadyProcessedException } from "../exceptions/so-exceptions";
import { Naite } from "../naite/naite";
import { mapAsync } from "../utils/async-utils";
import { isTest } from "../utils/controller";
import { type AbsolutePath } from "../utils/path-utils";
import { isObjectValue } from "../utils/runtime-value";
import { generateTemplate } from "./code-generator";
import { copyFileWithReplaceCoreToShared } from "./file-copy";
import { trackWritten } from "./file-tracking";
import { syncerFileExists, syncerFilesystem } from "./filesystem-dependencies";

/** sync가 다시 만드는 생성물의 옵션입니다. 쓴 경로를 반환하면 syncer가 모아 actionLintFiles로 한 번에 린트합니다. */
const REGENERATE = { overwrite: true, deferLint: true };

/**
 * 린트하지 않고 쓴 파일들에 oxlint를 한 번에 돌리고, 고쳐진 파일만 다시 씁니다.
 * oxlint는 뜨는 데만 수백 ms가 들어 파일마다 돌리면 sync 시간의 절반이 됩니다.
 * 체크섬을 갱신하기 전에 불러야 합니다.
 */
export async function actionLintFiles(filePaths: AbsolutePath[]): Promise<void> {
  await mapAsync(unique(filePaths), async (filePath) => {
    const code = await syncerFilesystem.readFile(filePath, "utf-8");
    const linted = await runOxlint(code);
    if (linted === code) {
      return;
    }
    await syncerFilesystem.writeFile(filePath, await runOxfmt(linted, filePath));
    await trackWritten(filePath);
  });
}

// web/.sonamu.env 에 현재 설정값 저장
export async function actionSyncConfig(): Promise<AbsolutePath[]> {
  const { host, port } = Sonamu.config.server.listen ?? {};
  const content = `API_HOST=${host ?? "localhost"}\nAPI_PORT=${port ?? 3000}`;

  Naite.t("actionSyncConfig", { content });
  const [ssoPaths] = await Promise.all([
    generateTemplate("generated_sso", {}, REGENERATE),
    ...Sonamu.config.sync.targets.map((target) => {
      return syncerFilesystem.writeFile(
        path.join(Sonamu.appRootPath, target, ".sonamu.env"),
        content,
      );
    }),
  ]);
  return ssoPaths;
}

/**
 * services.generated.ts를 생성합니다.
 * @param paramsArray
 * @returns 생성된 파일 경로 배열.
 */
export async function actionGenerateServices(
  paramsArray: {
    namesRecord: EntityNamesRecord;
  }[],
): Promise<AbsolutePath[]> {
  Naite.t("actionGenerateServices", paramsArray);

  // services.generated.ts 통합 파일 생성
  const servicesFile = await generateTemplate("services", {}, REGENERATE);

  return [...servicesFile];
}

/**
 * Entity에 딸린 초기 types.ts를 만들어줍니다.
 * @param entityId
 */
export async function actionGenerateInitialTypes(entityId: string): Promise<AbsolutePath[]> {
  return generateTemplate("init_types", { entityId });
}

/**
 * sonamu.generated.ts와 sonamu.generated.sso.ts를 생성합니다.
 * @returns 생성된 파일 경로 배열.
 */
export async function actionGenerateSchemas(): Promise<AbsolutePath[]> {
  return (
    await Promise.all([
      generateTemplate("generated_sso", {}, REGENERATE),
      generateTemplate("generated", {}, REGENERATE),
    ])
  ).flat();
}

/**
 * sonamu.generated.http를 생성합니다.
 * @returns 생성된 파일 경로.
 */
export async function actionGenerateHttps(): Promise<AbsolutePath> {
  const [res] = await generateTemplate("generated_http", { entityId: "dummy" }, REGENERATE);
  assert(res);
  return res;
}

/**
 * 최종 REST caster를 담는 API 전용 validator registry를 재생성합니다.
 * @returns 생성된 파일 경로. AOT가 아니어서 registry를 두지 않으면 빈 배열.
 */
export async function actionGenerateHttpValidators(): Promise<AbsolutePath[]> {
  const registryPath =
    /* SAFETY: TypeScript AST 파싱과 동기화 입력 계약이 이 값의 타입을 보장한다. */ path.join(
      Sonamu.apiRootPath,
      "src/application/sonamu.validators.generated.ts",
    ) as AbsolutePath;
  const policy = Sonamu.config.validation?.zodCompiler;
  const isAot = isObjectValue(policy) && policy !== null && policy.api === "aot";
  if (!isAot) {
    // opt-out/JIT 전환 뒤 AOT compile import가 애플리케이션에 남지 않도록 산출물도 함께 정리합니다.
    if (await syncerFileExists(registryPath)) {
      await syncerFilesystem.unlink(registryPath);
    }
    return [];
  }

  return generateTemplate("http_validators", {}, REGENERATE);
}

/**
 * queries.generated.ts 재생성합니다.
 * @returns 생성된 파일 경로 배열.
 */
export async function actionGenerateSsrQueries(): Promise<AbsolutePath[]> {
  return generateTemplate("queries", {}, REGENERATE);
}

/**
 * entry-server.generated.tsx를 생성합니다.
 * 다른 액션들과 달리, 이미 파일이 있으면 그냥 놔둡니다. 그래서 함수 이름 끝에 써놨어요 ㅎ
 * 입력 의존 없는 정적 코드라 매번 overwrite는 mtime만 갱신하는 의미 없는 동작.
 * 템플릿 자체가 변경된 경우(Sonamu 업그레이드)에는 사용자가 파일을 삭제한 뒤 sync로 재생성.
 * @returns 생성된 파일 경로 배열 (이미 있으면 빈 배열).
 */
export async function actionGenerateSsrEntryServerIfNotExists(): Promise<AbsolutePath[]> {
  try {
    // 이미 있어서 버릴 코드에 린트를 돌리지 않게, 실제로 쓴 뒤에만 린트합니다.
    const written = await generateTemplate(
      "entry_server",
      {},
      { overwrite: false, deferLint: true },
    );
    await actionLintFiles(written);
    return written;
  } catch (e) {
    // generateTemplate은 overwrite: false에서 파일이 이미 있으면 예외를 던집니다.
    // IfNotExists 의미상 "그냥 놔둔다"가 정상이므로 빈 배열로 변환합니다.
    if (e instanceof AlreadyProcessedException) {
      return [];
    }
    throw e;
  }
}

/**
 * 주어진 .ts 파일들(api에 있다고 가정)을 모든 타겟 디렉토리의 services에 갖다 둡니다.
 * 이때 내부의 sonamu import는 sonamu.shared.ts import로 치환되고,
 * 경로의 /application/은 /services/로 치환됩니다.
 *
 * @param tsPaths 복사할 파일들의 절대 경로
 * @returns 각 타겟에 복사된 파일들의 절대 경로 배열 (flat).
 */
export async function actionSyncFilesToTargets(tsPaths: AbsolutePath[]): Promise<AbsolutePath[]> {
  const { targets } = Sonamu.config.sync;
  const { dir: apiDir } = Sonamu.config.api;

  return (
    await Promise.all(
      targets.map(async (target) =>
        Promise.all(
          tsPaths.map(async (realSrc) => {
            const dst =
              /* SAFETY: TypeScript AST 파싱과 동기화 입력 계약이 이 값의 타입을 보장한다. */ realSrc
                .replace(`/${apiDir}/`, `/${target}/`)
                .replace("/application/", "/services/") as AbsolutePath;
            const dir = dirname(dst);
            if (!(await syncerFileExists(dir))) {
              await syncerFilesystem.mkdir(dir, { recursive: true });
            }
            await copyToTarget(realSrc, dst);
            !isTest() &&
              console.log(
                chalk.bold("Copied: ") + chalk.blue(dst.replace(`${Sonamu.appRootPath}/`, "")),
              );
            return dst;
          }),
        ),
      ),
    )
  ).flat();
}

/**
 * shared 템플릿으로부터 sonamu.shared.ts 파일을 만들어서 모든 타겟 디렉토리에 갖다 둡니다.
 * 파일을 만드는 과정에서 여러 치환 가공이 일어납니다.
 *
 * 다른 액션들과 달리, 이미 파일이 있으면 그냥 놔둡니다. 그래서 함수 이름 끝에 써놨어요 ㅎ
 */
export async function actionCopySharedToTargetsIfNotExists(): Promise<void> {
  const { targets } = Sonamu.config.sync;

  // plural.ts 내용을 읽어서 shared 파일에 삽입합니다.
  const dictUtilsPath = path.join(
    import.meta.dirname.replace("/dist/", "/src/"),
    "../dict/utils.ts",
  );
  const dictUtilsCode = (await syncerFileExists(dictUtilsPath))
    ? await syncerFilesystem.readFile(dictUtilsPath, "utf-8")
    : "";

  // 특정 변수 치환을 위해서 사용합니다.
  const convertMap = {
    baseUrl:
      Sonamu.config.server.baseUrl ??
      `http://${Sonamu.config.server.listen?.host ?? "localhost"}:${Sonamu.config.server.listen?.port ?? 3000}`,
    dictUtils: dictUtilsCode,
  };

  for (const target of targets) {
    // 지금 가져가려는 이 파일은 Sonamu 코드베이스의 일부입니다.
    // 그런데 dist 속 빌드된 소스 코드 파일이 필요한 것이 아니고, src에만 있는 텍스트 파일이 필요합니다.
    // 따라서 /src/에서 찾습니다.
    const srcPath = path.join(
      import.meta.dirname.replace("/dist/", "/src/"),
      `../shared/${target}.shared.ts.txt`,
    );
    if (!(await syncerFileExists(srcPath))) {
      continue;
    }
    if (!(await syncerFileExists(path.join(Sonamu.appRootPath, target)))) {
      throw new Error(
        `Tried to copy sonamu.shared.ts to target '${target}' but the target directory does not exist. Please check your project directory structure.`,
      );
    }

    const fullText = await syncerFilesystem.readFile(srcPath, "utf-8");
    const convertedText = Object.entries(convertMap).reduce(
      (acc, [key, value]) => acc.replace(`$[[${key}]]`, value),
      fullText,
    );

    // 이건 프로젝트에 .ts 소스 코드 파일을 생성하는 것이므로 src의 .ts 경로로 갑니다.
    const destPath = path.join(Sonamu.appRootPath, target, "src/services/sonamu.shared.ts");

    // 정말 혹시나지만 target 디렉토리는 있어도 src/services 디렉토리는 없을 수 있으므로 미리 생성해줍니다.
    if (!(await syncerFileExists(path.dirname(destPath)))) {
      await syncerFilesystem.mkdir(path.dirname(destPath), { recursive: true });
      console.warn(`Created directory '${path.dirname(destPath)}' because it did not exist.`);
    }

    // 파일이 이미 존재하면 건너뜁니다.
    // sonamu.shared.ts는 프로젝트에서 자유롭게 커스터마이징할 수 있어야 하므로,
    // 최초 1회만 생성하고 이후에는 덮어쓰지 않습니다.
    // 템플릿 내용($[[dictUtils]] 등)이 변경되었을 때 반영이 필요하면,
    // 해당 파일을 삭제한 뒤 `pnpm sonamu sync`로 재생성하면 됩니다.
    if (await syncerFileExists(destPath)) {
      continue;
    }

    await syncerFilesystem.writeFile(destPath, await formatCode(convertedText, destPath));
    !isTest() &&
      console.log(chalk.bold("Copied: ") + chalk.blue(path.relative(Sonamu.appRootPath, destPath)));
  }
}

/**
 * Sonamu Dictionary(SD)를 모든 타겟(api + web/app 등)에 동기화합니다.
 *
 * 각 타겟에 대해:
 * - target이 api가 아니면 사용자 작성 locale 파일(ko.ts/en.ts/...)을 api → target으로 복사
 * - sd 템플릿을 렌더링해서 sd.generated.ts 생성 (overwrite)
 *
 * 한 타겟에서 실패해도 다른 타겟은 계속 진행합니다.
 *
 * @returns 쓴 파일들의 절대 경로. 실패한 타겟의 것은 빠집니다.
 */
export async function actionSyncSonamuDictionary(): Promise<AbsolutePath[]> {
  const { targets } = Sonamu.config.sync;
  const i18nConfig = Sonamu.config.i18n;

  const targetList =
    /* SAFETY: TypeScript AST 파싱과 동기화 입력 계약이 이 값의 타입을 보장한다. */ [
      "api",
      ...targets,
    ] as ("api" | "web" | "app")[];

  const apiI18nDir = path.join(Sonamu.appRootPath, Sonamu.config.api.dir, "src/i18n");

  const written = await mapAsync(targetList, async (target) => {
    try {
      // web/app의 경우 locale 파일들을 api에서 복사
      const localePaths =
        target === "api"
          ? []
          : await syncLocaleFiles(target, apiI18nDir, i18nConfig.supportedLocales);

      return [...localePaths, ...(await generateTemplate("sd", { target }, REGENERATE))];
    } catch (e) {
      console.error(`Failed to generate SD template for ${target}:`, e);
      return [];
    }
  });
  return written.flat();
}

/**
 * api의 locale 파일을 web/app으로 복사합니다.
 */
async function syncLocaleFiles(
  target: string,
  apiI18nDir: string,
  locales: string[],
): Promise<AbsolutePath[]> {
  const targetI18nDir = path.join(Sonamu.appRootPath, target, "src/i18n");

  // 디렉토리가 없으면 생성
  await syncerFilesystem.mkdir(targetI18nDir, { recursive: true });

  return mapAsync(locales, async (locale) => {
    const sourceFile = path.join(apiI18nDir, `${locale}.ts`);
    const targetFile =
      /* SAFETY: TypeScript AST 파싱과 동기화 입력 계약이 이 값의 타입을 보장한다. */ path.join(
        targetI18nDir,
        `${locale}.ts`,
      ) as AbsolutePath;

    await copyToTarget(sourceFile, targetFile);
    !isTest() &&
      console.log(chalk.bold("Copied: ") + chalk.cyan(`${target}/src/i18n/${locale}.ts`));
    return targetFile;
  });
}

/**
 * api의 .ts 파일 하나를 타겟에 복사하고, 우리가 쓴 파일로 등록합니다.
 */
async function copyToTarget(source: string, destination: AbsolutePath): Promise<void> {
  const syncHeader = [
    "/**",
    " * @generated",
    " * API에서 동기화된 파일입니다. 직접 수정하지 마세요.",
    " */",
  ].join("\n");
  await copyFileWithReplaceCoreToShared(source, destination, syncHeader);
  await trackWritten(destination);
}
