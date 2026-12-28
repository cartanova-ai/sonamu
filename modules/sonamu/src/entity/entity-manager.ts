import assert from "assert";
import { glob, readFile } from "fs/promises";
import path from "path";

import chalk from "chalk";
import inflection from "inflection";
import { prettifyError, z } from "zod";

import { Sonamu } from "../api/sonamu";
import { ensureTsLoaderRegistered } from "../bin/ts-loader-registration";
import { isSourceRuntime } from "../env";
import {
  EntityJsonSchema,
  isSearchTextJsonSourceZodType,
  isSearchTextProp,
  SonamuFileArraySchema,
  SonamuFileSchema,
} from "../types/types";
import { type EntityIndex, type EntityJson } from "../types/types";
import { importMembers } from "../utils/esm-utils";
import { type AbsolutePath } from "../utils/path-utils";
import { runtimePath } from "../utils/path-utils";
import { findTypeModulePaths } from "../utils/type-module-paths";
import { type Entity } from "./entity";
import { assertEntityJsonCodegenSafe } from "./entity-codegen-safety";

export type EntityNamesRecord = Record<
  "fs" | "fsPlural" | "camel" | "camelPlural" | "capital" | "capitalPlural" | "upper" | "constant",
  string
>;
export type TableSpec = {
  name: string;
  uniqueIndexes: EntityIndex[];
  jsonColumns: string[];
};

function parseEntityJson(source: string) {
  try {
    return JSON.parse(source);
  } catch (cause) {
    // JSON 파서 계약 밖의 오류는 구문 오류로 정규화하고 원인을 보존합니다.
    if (!(cause instanceof SyntaxError)) {
      throw new SyntaxError("entity.json 파싱 중 예기치 않은 오류가 발생했습니다.", { cause });
    }
    throw cause;
  }
}

class EntityManagerClass {
  private entities: Map<string, Entity> = new Map();
  public modulePaths: Map<string, string> = new Map();
  /** types 모듈과 생성 파일이 export한 Zod 스키마 (타입 이름 → 스키마) */
  public typeSchemas: Map<string, z.ZodType> = new Map();
  private tableSpecs: Map<string, TableSpec> = new Map();
  public isAutoloaded: boolean = false;
  // reload()가 Sonamu 초기화 없이도 같은 루트를 다시 읽도록 명시적 api root를 보존합니다.
  private explicitApiRootPath: string | undefined;

  // 경로 전달받아 모든 entity.json 파일 로드
  async autoload(doSilent: boolean = false, explicitApiRootPath?: string) {
    if (this.isAutoloaded) {
      return;
    }
    this.explicitApiRootPath = explicitApiRootPath;
    const apiRootPath = explicitApiRootPath ?? Sonamu.apiRootPath;
    if (isSourceRuntime()) {
      await ensureTsLoaderRegistered(apiRootPath);
    }

    await this.registerEntityFiles(apiRootPath, { doSilent });
    await this.registerNonEntityTypeModulePaths(apiRootPath);
    await this.validateAllRegisteredSearchTextJsonSources(apiRootPath);

    this.isAutoloaded = true;
  }

  /**
   * 프로젝트 코드를 import하지 않고 entity.json만 등록합니다.
   *
   * types 모듈에 정의한 타입은 등록되지 않으므로 코드 생성 준비처럼 엔티티 정의만 필요할 때 씁니다.
   * 다 쓴 뒤 clear()로 비우면 autoload()가 처음부터 다시 등록합니다.
   */
  async loadDefinitions(apiRootPath: string): Promise<void> {
    this.clear();
    await this.registerEntityFiles(apiRootPath, { importTypes: false });
  }

  private async registerEntityFiles(
    apiRootPath: string,
    { doSilent = false, importTypes = true }: { doSilent?: boolean; importTypes?: boolean },
  ): Promise<void> {
    const pathPattern = path.join(apiRootPath, "/src/application/**/*.entity.json");

    for await (const file of glob(path.resolve(pathPattern))) {
      const json = parseEntityJson((await readFile(file)).toString());

      // entity.json 스키마 검증
      const error = this.schemaValidate(json);
      if (error) {
        const relativePath = path.relative(apiRootPath, file);
        const errorMessage = prettifyError(error);
        if (!doSilent) {
          console.error(
            chalk.red(`Invalid entity.json schema: ${relativePath}\n${chalk.yellow(errorMessage)}`),
          );
        }
      }

      await this.register(json, {
        deferSearchTextJsonSourceValidation: true,
        importTypes,
        apiRootPath,
        source: path.relative(apiRootPath, file),
      });
    }
  }

  schemaValidate<Value>(json: Value) {
    const result = EntityJsonSchema.safeParse(json);
    return result.success ? null : result.error;
  }

  /** 등록한 엔티티, 모듈 경로, 타입, 테이블 스펙을 모두 비웁니다. */
  clear(): void {
    this.entities.clear();
    this.modulePaths.clear();
    this.typeSchemas.clear();
    this.tableSpecs.clear();
    this.isAutoloaded = false;
  }

  async reload(doSilent: boolean = false, explicitApiRootPath?: string) {
    this.clear();

    return await this.autoload(doSilent, explicitApiRootPath ?? this.explicitApiRootPath);
  }

  async register(
    json: EntityJson,
    options: {
      deferSearchTextJsonSourceValidation?: boolean;
      /** false이면 types 모듈을 import하지 않습니다. */
      importTypes?: boolean;
      apiRootPath?: string;
      /** 검증 오류 메시지에 표시할 출처(entity.json 경로) */
      source?: string;
    } = {},
  ): Promise<void> {
    // 생성 코드에 그대로 들어가는 값은 등록 전에 강제 검증합니다(스키마 경고와 달리 로드를 중단).
    assertEntityJsonCodegenSafe(json, options.source);
    const { Entity } = await import("./entity");
    const entity = new Entity(json);
    await entity.registerModulePaths(options.apiRootPath, { importTypes: options.importTypes });
    if (!options.deferSearchTextJsonSourceValidation) {
      await this.validateSearchTextJsonSources(entity, options.apiRootPath);
    }
    entity.registerTableSpecs();
    this.entities.set(json.id, entity);
  }

  /**
   * 디스크의 entity.json을 다시 읽어 등록합니다.
   * 저장이 거부된 뒤 메모리에 남은 값을 마지막으로 저장된 상태로 되돌릴 때 씁니다.
   */
  async registerFromFile(jsonPath: string): Promise<void> {
    const json = parseEntityJson((await readFile(jsonPath)).toString());
    await this.register(json, { source: jsonPath });
  }

  /**
   * 등록된 모든 엔티티가 생성 코드에 안전하게 들어갈 수 있는지 검사합니다.
   * 코드 생성 직전의 마지막 방어선으로, 저장을 거치지 않고 메모리에서 바뀐 값도 막습니다.
   */
  assertAllCodegenSafe(): void {
    for (const entity of this.entities.values()) {
      assertEntityJsonCodegenSafe(entity.toJson());
    }
  }

  async validateAllRegisteredSearchTextJsonSources(apiRootPath?: string): Promise<void> {
    for (const entity of this.entities.values()) {
      await this.validateSearchTextJsonSources(entity, apiRootPath);
    }
  }

  private async validateSearchTextJsonSources(entity: Entity, apiRootPath?: string): Promise<void> {
    const propsByName = new Map(entity.props.map((prop) => [prop.name, prop]));

    for (const prop of entity.props) {
      if (!isSearchTextProp(prop)) {
        continue;
      }

      for (const source of prop.sourceColumns) {
        const sourceProp = propsByName.get(source.name);
        if (!sourceProp || sourceProp.type !== "json") {
          continue;
        }

        const zodType = await this.resolveSearchTextJsonSourceType(
          entity,
          sourceProp.id,
          apiRootPath,
        );
        if (!zodType) {
          throw new Error(
            `searchText source "${source.name}"의 json 타입 "${sourceProp.id}"을(를) 로드할 수 없습니다.`,
          );
        }

        if (!isSearchTextJsonSourceZodType(zodType)) {
          throw new Error(
            `searchText source "${source.name}"의 json 타입 "${sourceProp.id}"은(는) unwrap 후 z.array(z.string()) 이어야 합니다.`,
          );
        }
      }
    }
  }

  private async resolveSearchTextJsonSourceType(
    entity: Entity,
    typeId: string,
    explicitApiRootPath?: string,
  ): Promise<z.ZodTypeAny | null> {
    const localType = entity.types[typeId];
    if (localType instanceof z.ZodType) {
      return localType;
    }

    for (const registeredEntity of this.entities.values()) {
      const registeredType = registeredEntity.types[typeId];
      if (registeredType instanceof z.ZodType) {
        return registeredType;
      }
    }

    if (typeId === "SonamuFile") {
      return SonamuFileSchema;
    }
    if (typeId === "SonamuFile[]") {
      return SonamuFileArraySchema;
    }

    const modulePath = this.modulePaths.get(typeId);
    if (!modulePath) {
      return null;
    }

    const moduleFilePath = path.join(
      explicitApiRootPath ?? Sonamu.apiRootPath,
      runtimePath(`dist/application/${modulePath}.js`),
    );
    const importedMembers = await importMembers<unknown>(moduleFilePath);
    const matched = importedMembers.find(({ name }) => name === typeId);
    if (!matched || !(matched.value instanceof z.ZodType)) {
      return null;
    }

    return matched.value;
  }

  get(entityId: string): Entity {
    const entity = this.entities.get(entityId);
    if (entity === undefined) {
      throw new Error(`존재하지 않는 Entity 요청 ${entityId}`);
    }

    return entity;
  }

  getByTable(table: string): Entity {
    const entity = Array.from(this.entities.values()).find(
      (candidate) => candidate.table === table,
    );
    if (entity === undefined) {
      throw new Error(`존재하지 않는 Entity 요청 ${table}`);
    }

    return entity;
  }

  exists(entityId: string): boolean {
    const entity = this.entities.get(entityId);
    return entity !== undefined;
  }

  getAllIds(): string[] {
    return Array.from(EntityManager.entities.keys()).toSorted();
  }

  getAllEntities(): Entity[] {
    return Array.from(this.entities.values());
  }

  getAllParentIds(): string[] {
    return this.getAllIds().filter((entityId) => {
      const entity = this.get(entityId);
      return entity.parentId === undefined;
    });
  }

  getChildrenIds(parentId: string): string[] {
    return this.getAllIds().filter((entityId) => {
      const entity = this.get(entityId);
      return entity.parentId === parentId;
    });
  }

  setModulePath(key: string, modulePath: string): void {
    // console.debug(chalk.cyan(`setModulePath :: ${key} :: ${modulePath}`));
    this.modulePaths.set(key, modulePath);
  }

  getModulePath(key: string): string {
    const modulePath = this.modulePaths.get(key);
    if (modulePath === undefined) {
      throw new Error(`존재하지 않는 모듈 패스 요청 ${key}`);
    }

    return modulePath;
  }

  setTableSpec(tableSpec: TableSpec) {
    this.tableSpecs.set(tableSpec.name, tableSpec);
  }

  getTableSpec(key: string): TableSpec {
    const tableSpec = this.tableSpecs.get(key);
    if (tableSpec === undefined) {
      throw new Error(`존재하지 않는 테이블 스펙 요청 ${key}`);
    }

    return tableSpec;
  }

  getNamesFromId(entityId: string) {
    // entityId가 단복수 동형 단어인 경우 List 붙여서 생성
    const pluralized =
      inflection.pluralize(entityId) === entityId
        ? `${entityId}List`
        : inflection.pluralize(entityId);

    return {
      fs: inflection.dasherize(inflection.underscore(entityId)).toLowerCase(),
      fsPlural: inflection.dasherize(inflection.underscore(pluralized)).toLowerCase(),
      camel: inflection.camelize(entityId, true),
      camelPlural: inflection.camelize(pluralized, true),
      capital: entityId,
      capitalPlural: pluralized,
      upper: entityId.toUpperCase(),
      constant: inflection.underscore(entityId).toUpperCase(),
    } satisfies EntityNamesRecord;
  }

  /**
   * EntityId는 Model을 제외한 PascalCase 이름입니다. (ex. "User")
   * @param filePath
   * @returns
   */
  getEntityIdFromPath(filePath: AbsolutePath): string {
    const fileName = path.basename(filePath);
    const supportedSuffixes = [".model.ts", ".model.js", ".entity.json", ".frame.ts", ".frame.js"];
    const matchedSuffix = supportedSuffixes.find((suffix) => fileName.endsWith(suffix));

    assert(matchedSuffix, `지원하지 않는 entity 경로입니다: ${filePath}`);

    const entityBaseName = fileName.slice(0, -matchedSuffix.length);
    assert(entityBaseName.length > 0, `EntityId를 계산할 수 없는 경로입니다: ${filePath}`);

    return inflection.camelize(entityBaseName.replace(/-/g, "_"));
  }

  private async registerNonEntityTypeModulePaths(apiRootPath: string): Promise<void> {
    for (const filePath of await findTypeModulePaths(apiRootPath)) {
      const modulePath = this.getModulePathFromTypeFilePath(filePath);
      const importedMembers = await importMembers<unknown>(filePath);
      for (const { name, value } of importedMembers) {
        if (value instanceof z.ZodType) {
          this.setModulePath(name, modulePath);
          this.typeSchemas.set(name, value);
        }
      }
    }
  }

  private getModulePathFromTypeFilePath(filePath: string): string {
    const normalizedPath = filePath.replaceAll("\\", "/");
    const matched = normalizedPath.match(/\/(?:src|dist)\/application\/(.+)\.(?:ts|js)$/);

    if (!matched?.[1]) {
      throw new Error(`타입 파일의 모듈 경로를 계산할 수 없습니다: ${filePath}`);
    }

    return matched[1];
  }
}

export const EntityManager = new EntityManagerClass();
