import path from "path";

import chalk from "chalk";
import { unique } from "radashi";

import { Sonamu } from "../api/sonamu";
import { formatCode, runOxfmt } from "../code-formatting";
import { SD } from "../dict/sd";
import { EntityManager } from "../entity/entity-manager";
import { AlreadyProcessedException } from "../exceptions/so-exceptions";
import { Naite } from "../naite/naite";
import { type RenderedTemplate } from "../template/template";
import { TemplateManager } from "../template/template-manager";
import { BUILT_IN_TYPES } from "../template/zod-converter";
import {
  type GenerateOptions,
  type PathAndCode,
  type TemplateKey,
  type TemplateOptions,
} from "../types/types";
import { everyAsync, filterAsync } from "../utils/async-utils";
import { isTest } from "../utils/controller";
import { wrapIf } from "../utils/lodash-able";
import { type AbsolutePath } from "../utils/path-utils";
import { trackWritten } from "./file-tracking";
import { syncerFileExists, syncerFilesystem } from "./filesystem-dependencies";

/**
 * 템플릿을 렌더링하고 파일로 생성합니다.
 * overwrite 옵션이 false인 경우, 이미 존재하는 파일은 건너뜁니다.
 * sync target을 치환해 정규화한 출력 경로가 하나라도 Sonamu.appRootPath 밖이면 파일을 쓰기 전에 Error를 던집니다.
 * 심볼릭 링크의 실제 경로는 확인하지 않습니다.
 * @param key - 템플릿 키 (예: "entity", "model", "service" 등)
 * @param templateOptions - 템플릿 렌더링에 필요한 옵션
 * @param _generateOptions - 생성 옵션 (overwrite 여부, 린트를 나중으로 미룰지)
 * @returns 생성된 파일 경로 배열
 */
export async function generateTemplate<T extends TemplateKey>(
  key: T,
  templateOptions: TemplateOptions[T],
  _generateOptions?: GenerateOptions,
): Promise<AbsolutePath[]> {
  const generateOptions = {
    overwrite: false,
    deferLint: false,
    ..._generateOptions,
  };
  Naite.t("generateTemplate", { key, templateOptions, generateOptions });

  // 키 children
  const keys: TemplateKey[] = [key];

  // 템플릿 렌더
  const pathAndCodes = (
    await Promise.all(
      keys.map(async (templateKey) => {
        return await renderTemplate(templateKey, templateOptions, generateOptions);
      }),
    )
  ).flat();

  // 존재 확인이나 쓰기 전에 모든 대상 경로가 앱 루트 안인지 먼저 확인한다.
  pathAndCodes.forEach(getDstFilePaths);

  const filteredPathAndCodes: PathAndCode[] = await (async () => {
    if (generateOptions.overwrite) {
      return pathAndCodes;
    } else {
      return await filterAsync(pathAndCodes, async (pathAndCode) => {
        return await everyAsync(
          getDstFilePaths(pathAndCode),
          async (dstPath) => !(await syncerFileExists(dstPath)),
        );
      });
    }
  })();

  if (filteredPathAndCodes.length === 0) {
    throw new AlreadyProcessedException(SD("sonamu.error.allFilesExist"));
  }

  return (
    await Promise.all(
      filteredPathAndCodes.map((pathAndCode) => writeCodeToPathEachTarget(pathAndCode)),
    )
  ).flat();
}

/**
 * 템플릿을 렌더링하여 PathAndCode 객체를 반환합니다.
 * 파일로 쓰지 않고 메모리상에서만 렌더링합니다.
 * @param key - 템플릿 키
 * @param options - 템플릿 렌더링 옵션
 * @returns 경로와 코드 쌍의 배열
 */
export async function renderTemplate<T extends keyof TemplateOptions>(
  key: T,
  options: TemplateOptions[T],
  { deferLint = false }: Pick<GenerateOptions, "deferLint"> = {},
): Promise<PathAndCode[]> {
  Naite.t("renderTemplate", { key, options });

  // 메모리에서 바뀐 엔티티 값이 검증 없이 생성 코드로 나가지 않도록 렌더 직전에 다시 확인합니다.
  EntityManager.assertAllCodegenSafe();

  const template = TemplateManager.get(key);

  const rendered = await template.render(options);
  const resolved = await resolveRenderedTemplate(key, rendered, { deferLint });

  let preTemplateResolved: PathAndCode[] = [];
  if (rendered.preTemplates) {
    preTemplateResolved = (
      await Promise.all(
        rendered.preTemplates.map(({ key: preTemplateKey, options: preTemplateOptions }) => {
          return renderTemplate(preTemplateKey, preTemplateOptions, { deferLint });
        }),
      )
    ).flat();
  }

  return [resolved, ...preTemplateResolved];
}

/**
 * 렌더링 결과에 import 문과 헤더를 붙이고 포맷해 파일 하나의 경로와 코드로 만듭니다.
 */
export async function resolveRenderedTemplate(
  key: TemplateKey,
  result: RenderedTemplate,
  { deferLint = false }: Pick<GenerateOptions, "deferLint"> = {},
): Promise<PathAndCode> {
  Naite.t(`resolveRenderedTemplate${key}`, { key, result });

  const { target, path: filePath, body, importKeys, customHeaders } = result;

  // import 할 대상의 대상 path 추출
  const builtInSchemaNames = Object.values(BUILT_IN_TYPES).map(
    (info) =>
      /* SAFETY: TypeScript AST 파싱과 동기화 입력 계약이 이 값의 타입을 보장한다. */ info.schemaName as string,
  );
  const importDefs = importKeys
    // 내장 타입 스키마는 이미 sonamu에서 import되므로 제외
    .filter((importKey) => !builtInSchemaNames.includes(importKey))
    .reduce(
      (r, importKey) => {
        let modulePath = importKey;
        try {
          modulePath = EntityManager.getModulePath(importKey);
        } catch (error) {
          throw new Error(
            `[resolveRenderedTemplate:${key}] ${importKey} 모듈 경로 찾기 실패: ${error}`,
            { cause: error },
          );
        }
        let importPath = modulePath;
        if (modulePath.includes("/") || modulePath.includes(".")) {
          importPath = wrapIf(path.relative(path.dirname(filePath), modulePath), (p) => [
            !p.startsWith("."),
            `./${p}`,
          ]);
        }

        // 같은 파일에서 import 하는 경우 keys 로 나열 처리
        const existsOne = r.find((importDef) => importDef.from === importPath);
        if (existsOne) {
          existsOne.keys = unique(existsOne.keys.concat(importKey));
        } else {
          r.push({
            keys: [importKey],
            from: importPath,
          });
        }
        return r;
      },
      /* SAFETY: TypeScript AST 파싱과 동기화 입력 계약이 이 값의 타입을 보장한다. */ [] as {
        keys: string[];
        from: string;
      }[],
    )
    // 셀프 참조 방지
    .filter((importDef) => !filePath.endsWith(`${importDef.from.replace("./", "")}.ts`));

  // 커스텀 헤더 포함하여 헤더 생성
  const header = [
    ...(customHeaders ?? []),
    ...importDefs.map(
      (importDef) => `import { ${importDef.keys.join(", ")} } from '${importDef.from}'`,
    ),
  ].join("\n");

  const formatted = await (async () => {
    if (key === "generated_http") {
      return [header, body].join("\n\n");
    } else {
      Naite.t("resolveRenderedTemplate:beforeFormat", { key, header, body });
      const formattedCode = await (deferLint ? runOxfmt : formatCode)(
        [header, body].join("\n\n"),
        `${Sonamu.appRootPath}/${filePath}`,
      );
      Naite.t(`resolveRenderedTemplate:formatted:${key}`, formattedCode);
      return formattedCode;
    }
  })();

  return {
    path: `${target}/${filePath}`,
    code: formatted,
  };
}

/**
 * 렌더링된 경로를 sync target별 절대 경로로 펼칩니다.
 * `..` 등으로 앱 루트 밖을 가리키는 경로가 하나라도 있으면 예외를 던져 파일을 만들지 않습니다.
 */
function getDstFilePaths(pathAndCode: PathAndCode): AbsolutePath[] {
  const { targets } = Sonamu.config.sync;
  const filePath =
    /* SAFETY: TypeScript AST 파싱과 동기화 입력 계약이 이 값의 타입을 보장한다. */ `${Sonamu.appRootPath}/${pathAndCode.path}` as AbsolutePath;

  const dstFilePaths = unique(
    /* SAFETY: TypeScript AST 파싱과 동기화 입력 계약이 이 값의 타입을 보장한다. */ targets.map(
      (target) => filePath.replace("/:target/", `/${target}/`),
    ) as AbsolutePath[],
  );

  // 심볼릭 링크로 연결된 target 디렉터리는 그대로 허용하도록 실제 경로가 아닌 정규화한 경로로 판정한다.
  const appRootPath = path.resolve(Sonamu.appRootPath);
  for (const dstFilePath of dstFilePaths) {
    const relativePath = path.relative(appRootPath, path.resolve(dstFilePath));
    const isInsideAppRoot =
      relativePath !== "" &&
      relativePath !== ".." &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath);
    if (!isInsideAppRoot) {
      throw new Error(`생성 경로가 앱 루트 밖을 가리킵니다: ${pathAndCode.path}`);
    }
  }
  return dstFilePaths;
}

async function writeCodeToPathEachTarget(pathAndCode: PathAndCode): Promise<AbsolutePath[]> {
  const { appRootPath } = Sonamu;
  const dstFilePaths = getDstFilePaths(pathAndCode);
  return await Promise.all(
    dstFilePaths.map(async (dstFilePath) => {
      const dir = path.dirname(dstFilePath);
      if (!(await syncerFileExists(dir))) {
        await syncerFilesystem.mkdir(dir, { recursive: true });
      }
      await syncerFilesystem.writeFile(dstFilePath, pathAndCode.code);
      // 방금 우리가 쓴 path를 등록 → dev watcher의 후속 change 이벤트가
      // 외부 변경으로 오인되지 않도록 거름 가드 자료 제공.
      await trackWritten(dstFilePath);
      !isTest() &&
        console.log(
          chalk.bold("Generated: ") + chalk.blue(`${dstFilePath.replace(`${appRootPath}/`, "")}`),
        );
      return dstFilePath;
    }),
  );
}
