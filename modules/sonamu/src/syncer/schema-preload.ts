import path from "path";

import ts from "@typescript/typescript6";
import { isEqual } from "radashi";

import { Sonamu } from "../api/sonamu";
import { type Entity } from "../entity/entity";
import { EntityManager } from "../entity/entity-manager";
import { Template__generated } from "../template/implementations/generated.template";
import { Template__generated_sso } from "../template/implementations/generated_sso.template";
import { BUILT_IN_TYPES, placeholderTypeToZodCode } from "../template/zod-converter";
import { type AbsolutePath } from "../utils/path-utils";
import { resolveRenderedTemplate } from "./code-generator";
import { trackPreloadedSchema } from "./file-tracking";
import { syncerFileExists, syncerFilesystem } from "./filesystem-dependencies";

const SCHEMA_FILE = "sonamu.generated.ts";
const SSO_SCHEMA_FILE = "sonamu.generated.sso.ts";
const NOTICE =
  "// sync가 프로젝트 코드를 불러오기 전에 만든 임시본입니다. sync가 끝까지 실행되면 최종본으로 바뀝니다.";

type GeneratedDeclaration = {
  name: string;
  code: string;
  /** const 선언의 값. 타입 선언에는 없습니다. */
  initializer?: string;
};

type GeneratedImport = {
  name: string;
  from: string;
  code: string;
};

type GeneratedSource = {
  code: string;
  declarations: GeneratedDeclaration[];
  imports: GeneratedImport[];
};

/**
 * 프로젝트 코드를 불러오기 전에 sonamu.generated.ts와 sonamu.generated.sso.ts를 entity.json에 맞춥니다.
 *
 * 프로젝트 코드를 실행하지 않고 만들기 때문에 sync가 만드는 최종본과 두 가지가 다릅니다.
 * - types 모듈에 정의한 타입은 기존 파일에 있는 정의나 import를 재사용합니다.
 *   기존 파일에 없는 타입은 정의를 알 수 없어 이름만 단 z.unknown()을 자리표시자로 둡니다.
 * - entity.json에서 빠진 이름도 남겨 둡니다. enum 이름을 바꾸고 코드는 아직 고치지 않은 상태에서도
 *   sync가 끝나야, 새로 생성된 타입을 보고 코드를 고칠 수 있습니다.
 *
 * 이 파일을 쓴 뒤에는 반드시 sync가 이어져 최종본을 만들어야 합니다.
 */
export async function preloadSchemas(): Promise<void> {
  const applicationPath = path.join(Sonamu.apiRootPath, "src/application");
  const schemaPath = path.join(applicationPath, SCHEMA_FILE);
  const ssoSchemaPath = path.join(applicationPath, SSO_SCHEMA_FILE);
  const previousSchema = await readGeneratedSource(schemaPath);
  const previousSsoSchema = await readGeneratedSource(ssoSchemaPath);

  try {
    await EntityManager.loadDefinitions(Sonamu.apiRootPath);
    await registerImportedTypes(applicationPath, previousSchema);

    // 이어지는 sync가 최종본을 만들어 린트하므로 여기서는 린트하지 않습니다.
    const schema = await resolveRenderedTemplate(
      "generated",
      new PreloadGeneratedTemplate(previousSchema).render(),
      { deferLint: true },
    );
    const ssoSchema = await resolveRenderedTemplate(
      "generated_sso",
      new PreloadGeneratedSsoTemplate(previousSsoSchema).render(),
      { deferLint: true },
    );

    await writePreloadedSchema(schemaPath, schema.code, previousSchema);
    await writePreloadedSchema(ssoSchemaPath, ssoSchema.code, previousSsoSchema);
  } finally {
    // 이어지는 초기화에서 types 모듈까지 포함해 처음부터 다시 등록하게 합니다.
    EntityManager.clear();
  }
}

/** 설정과 types 모듈 없이 렌더링하는 sonamu.generated.ts 템플릿입니다. */
class PreloadGeneratedTemplate extends Template__generated {
  constructor(private readonly previous: GeneratedSource) {
    super();
  }

  override getTargetAndPath() {
    return { target: "", path: SCHEMA_FILE };
  }

  protected override getCustomScalarCodes(
    _entities: Entity[],
    importKeys: string[],
  ): Map<string, string> {
    const builtInSchemaNames: string[] = Object.values(BUILT_IN_TYPES).map(
      ({ schemaName }) => schemaName,
    );
    const codes = new Map<string, string>();
    for (const importKey of [...importKeys]) {
      if (builtInSchemaNames.includes(importKey) || EntityManager.modulePaths.has(importKey)) {
        continue;
      }
      const previousCode = this.previous.declarations.find(
        ({ name, initializer }) => name === importKey && initializer !== undefined,
      )?.initializer;
      const code = previousCode ?? placeholderTypeToZodCode(importKey);
      importKeys.push(...builtInSchemaNames.filter((schemaName) => code.includes(schemaName)));
      codes.set(importKey, code);
    }
    return codes;
  }
}

/** 설정 없이 렌더링하는 sonamu.generated.sso.ts 템플릿입니다. */
class PreloadGeneratedSsoTemplate extends Template__generated_sso {
  constructor(private readonly previous: GeneratedSource) {
    super();
  }

  override getTargetAndPath() {
    return { target: "", path: SSO_SCHEMA_FILE };
  }

  // 아직 설정을 읽지 않았으므로 auth를 쓰는 프로젝트인지는 기존 파일로 판단합니다.
  protected override hasAuthConfig(): boolean {
    return this.previous.code.includes("interface ContextExtend");
  }

  // SonamuUser 타입은 기존 파일의 선언을 그대로 남깁니다.
  protected override getAuthUserTypeSourceCode(): null {
    return null;
  }
}

/**
 * 기존 파일이 import하던 타입을 같은 경로에서 import하도록 등록합니다.
 *
 * 그사이 파일을 옮기거나 지운 타입은 등록하지 않습니다. 자리표시자로 두면 sync가 최종본에서 맞는 경로를 찾습니다.
 * 여기서 새 경로를 추측하면 최종본에는 없을 순환 import를 만들 수 있습니다.
 */
async function registerImportedTypes(
  applicationPath: string,
  previous: GeneratedSource,
): Promise<void> {
  // 엔티티의 types 모듈은 sonamu.generated.ts를 import하므로 최종본도 import하지 않고 인라인합니다.
  const entityTypesModules = new Set(
    EntityManager.getAllEntities().map(
      ({ names }) => `./${names.parentFs}/${names.parentFs}.types`,
    ),
  );
  for (const { name, from } of previous.imports) {
    const filePath = path.join(applicationPath, `${from}.ts`);
    if (
      !from.endsWith(".types") ||
      entityTypesModules.has(from) ||
      EntityManager.modulePaths.has(name) ||
      !(await syncerFileExists(filePath))
    ) {
      continue;
    }
    const source = await syncerFilesystem.readFile(filePath, "utf-8");
    if (new RegExp(`^export const ${name}\\b`, "m").test(source)) {
      EntityManager.setModulePath(name, from.slice("./".length));
    }
  }
}

async function writePreloadedSchema(
  filePath: string,
  code: string,
  previous: GeneratedSource,
): Promise<void> {
  const preloadedCode = keepRemovedDeclarations(code, previous);
  // 달라질 것이 없으면 그대로 둡니다. 지난번 sync가 실패해 남은 임시본이면 다시 쓰고 등록해야 합니다.
  if (
    !previous.code.startsWith(NOTICE) &&
    isEqual(getSortedStatements(parseGeneratedSource(preloadedCode)), getSortedStatements(previous))
  ) {
    return;
  }

  await syncerFilesystem.writeFile(filePath, `${NOTICE}\n${preloadedCode}`);
  trackPreloadedSchema(
    /* SAFETY: preloadSchemas()가 apiRootPath 아래의 절대 경로만 넘긴다. */ filePath as AbsolutePath,
  );
}

/** 기존 파일에는 있지만 새 코드에는 없는 선언을 필요한 import와 함께 뒤에 붙입니다. */
function keepRemovedDeclarations(code: string, previous: GeneratedSource): string {
  const current = parseGeneratedSource(code);
  const currentNames = new Set(
    [...current.declarations, ...current.imports].map(({ name }) => name),
  );
  const removedDeclarations = previous.declarations.filter(({ name }) => !currentNames.has(name));
  if (removedDeclarations.length === 0) {
    return code;
  }

  const removedCode = removedDeclarations.map((declaration) => declaration.code).join("\n");
  const requiredImports = previous.imports.filter(
    ({ name }) => !currentNames.has(name) && new RegExp(`\\b${name}\\b`).test(removedCode),
  );
  return [
    code,
    "// entity.json에서 빠졌지만 코드가 아직 쓰고 있을 수 있어 남겨 둔 선언입니다.",
    ...requiredImports.map(toLoadableImportCode),
    removedCode,
    "",
  ].join("\n");
}

/** 남겨 둔 선언이 쓰는 import입니다. 타입 파일을 옮기거나 지웠으면 자리표시자로 바꿉니다. */
function toLoadableImportCode({ name, from, code }: GeneratedImport): string {
  return from.endsWith(".types") && !EntityManager.modulePaths.has(name)
    ? `const ${name} = ${placeholderTypeToZodCode(name)};`
    : code;
}

function getSortedStatements({ declarations, imports }: GeneratedSource): string[] {
  return [...declarations, ...imports].map(({ code }) => code).toSorted();
}

/** 생성 파일을 읽습니다. 파일이 없거나 병합 충돌 등으로 문법이 깨져 있으면 빈 파일로 봅니다. */
async function readGeneratedSource(filePath: string): Promise<GeneratedSource> {
  const code = (await syncerFileExists(filePath))
    ? await syncerFilesystem.readFile(filePath, "utf-8")
    : "";
  const { diagnostics = [] } = ts.transpileModule(code, { reportDiagnostics: true });
  return parseGeneratedSource(diagnostics.length > 0 ? "" : code);
}

/** 생성 파일의 최상위 선언과 import를 이름으로 찾을 수 있게 파싱합니다. */
function parseGeneratedSource(code: string): GeneratedSource {
  const sourceFile = ts.createSourceFile(SCHEMA_FILE, code, ts.ScriptTarget.Latest);
  const declarations: GeneratedDeclaration[] = [];
  const imports: GeneratedImport[] = [];

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      imports.push(...parseImport(statement, sourceFile));
    } else if (ts.isVariableStatement(statement)) {
      // 생성 코드는 const 하나를 한 문장으로 선언합니다.
      const [declaration] = statement.declarationList.declarations;
      if (declaration) {
        declarations.push({
          name: declaration.name.getText(sourceFile),
          code: statement.getText(sourceFile),
          initializer: declaration.initializer?.getText(sourceFile),
        });
      }
    } else if (ts.isTypeAliasDeclaration(statement)) {
      declarations.push({
        name: statement.name.text,
        code: statement.getText(sourceFile),
      });
    }
  }

  return { code, declarations, imports };
}

function parseImport(
  statement: ts.ImportDeclaration,
  sourceFile: ts.SourceFile,
): GeneratedImport[] {
  const { importClause, moduleSpecifier } = statement;
  const bindings = importClause?.namedBindings;
  if (!importClause || !bindings || !ts.isNamedImports(bindings)) {
    return [];
  }

  const from = moduleSpecifier.getText(sourceFile).slice(1, -1);
  return bindings.elements.map((element) => {
    const modifier = importClause.isTypeOnly && !element.isTypeOnly ? "type " : "";
    return {
      name: element.name.text,
      from,
      code: `import { ${modifier}${element.getText(sourceFile)} } from "${from}";`,
    };
  });
}
