import path from "path";
/**
 * zod-converter 구성
 * 1. 유틸리티
 *  - getZodTypeById
 *
 * 2. Zod 타입 변환 (EntityProp -> ZodType)
 *  - propToZodType
 *
 * 3. EntityProp/Node -> Zod 코드 문자열
 *  - propToZodTypeDef
 *  - propNodeToZodTypeDef
 *
 * 4. Zod 타입 인스턴스를 해당하는 Zod 코드 문자열로 변환 (ZodType -> ZodCode)
 *  - zodTypeToZodCode
 *
 * 5. Zod 타입을 UI 렌더링에 사용할 수 있는 RenderingNode로 변환 (ZodType -> RenderingNode)
 *  - zodTypeToRenderingNode
 *  - resolveRenderType
 */

import inflection from "inflection";
import { z } from "zod";

import { Sonamu } from "../api/sonamu";
import { EntityManager } from "../entity/entity-manager";
import {
  BUILT_IN_TYPE_IDS,
  isBelongsToOneRelationProp,
  isBigIntegerArrayProp,
  isBigIntegerSingleProp,
  isBooleanArrayProp,
  isBooleanSingleProp,
  isDateArrayProp,
  isDateSingleProp,
  isEnumArrayProp,
  isEnumSingleProp,
  isIntegerArrayProp,
  isIntegerSingleProp,
  isJsonProp,
  isNumberArrayProp,
  isNumberSingleProp,
  isNumericArrayProp,
  isNumericSingleProp,
  isOneToOneRelationProp,
  isPlainDateProp,
  isRelationProp,
  isSearchTextProp,
  isStringArrayProp,
  isStringSingleProp,
  isTsVectorProp,
  isUuidArrayProp,
  isUuidSingleProp,
  isVectorArrayProp,
  isVectorSingleProp,
  isVirtualProp,
  getSonamuType,
  SonamuFileArraySchema,
  SonamuFileSchema,
} from "../types/types";
import {
  type EntityProp,
  type EntityPropNode,
  type RenderingNode,
  type ZodStringFormat,
} from "../types/types";
import { createImportUrl } from "../utils/esm-utils";
import { runtimePath } from "../utils/path-utils";
import { isObjectValue, isStringValue } from "../utils/runtime-value";

// <any>를 자제하고, Zod에서 제약하는 기본적인 Generic Type Parameter를 사용함.
type AnyZodRecord = z.ZodRecord<z.ZodString | z.ZodNumber | z.ZodSymbol, z.ZodType>;
type AnyZodObject = z.ZodObject;
type AnyZodNullable = z.ZodNullable<z.ZodType>;
type AnyZodDefault = z.ZodDefault<z.ZodType>;
type AnyZodUnion = z.ZodUnion<z.ZodType[]>;
type AnyZodArray = z.ZodArray<z.ZodType>;
type AnyZodOptional = z.ZodOptional<z.ZodType>;
type AnyZodTemplateLiteral = z.ZodTemplateLiteral;

/**
 * 내장 타입 정의 (Zod 스키마 + UI 렌더링 타입)
 */
export const BUILT_IN_TYPES = {
  SonamuFile: {
    schema: SonamuFileSchema,
    renderType: "json-sonamufile",
    schemaName: "SonamuFileSchema",
  },
  "SonamuFile[]": {
    schema: SonamuFileArraySchema,
    renderType: "json-sonamufile-array",
    schemaName: "SonamuFileArraySchema",
  },
} as const;

function getBuiltInSchemaName(zodType: z.ZodType): string | undefined {
  const matched = Object.entries(BUILT_IN_TYPES).find(
    ([typeId]) => getSonamuType(zodType) === typeId,
  );
  return matched?.[1].schemaName;
}

/**
 * zodFormat을 Zod 4 코드 문자열로 변환합니다.
 * Zod 4에서는 z.email(), z.uuid() 등 독립적인 함수 형태를 사용합니다.
 */
function zodFormatToCode(format: ZodStringFormat): string {
  switch (format) {
    case "isoDate":
      return "z.iso.date()";
    case "isoTime":
      return "z.iso.time()";
    case "isoDatetime":
      return "z.iso.datetime()";
    case "isoDuration":
      return "z.iso.duration()";
    case "hashMd5":
      return 'z.hash("md5")';
    case "hashSha1":
      return 'z.hash("sha1")';
    case "hashSha256":
      return 'z.hash("sha256")';
    case "hashSha384":
      return 'z.hash("sha384")';
    case "hashSha512":
      return 'z.hash("sha512")';
    default:
      return `z.${format}()`;
  }
}

/**
 * zodFormat을 Zod 4 타입으로 변환합니다.
 * Zod 4에서는 z.email(), z.uuid() 등 독립적인 함수 형태를 사용합니다.
 */
function zodFormatToType(format: ZodStringFormat): z.ZodType {
  switch (format) {
    case "email":
      return z.email();
    case "uuid":
      return z.uuid();
    case "url":
      return z.url();
    case "httpUrl":
      return z.httpUrl();
    case "hostname":
      return z.hostname();
    case "emoji":
      return z.emoji();
    case "base64":
      return z.base64();
    case "base64url":
      return z.base64url();
    case "hex":
      return z.hex();
    case "jwt":
      return z.jwt();
    case "nanoid":
      return z.nanoid();
    case "cuid":
      return z.cuid();
    case "cuid2":
      return z.cuid2();
    case "ulid":
      return z.ulid();
    case "ipv4":
      return z.ipv4();
    case "ipv6":
      return z.ipv6();
    case "mac":
      return z.mac();
    case "cidrv4":
      return z.cidrv4();
    case "cidrv6":
      return z.cidrv6();
    case "isoDate":
      return z.iso.date();
    case "isoTime":
      return z.iso.time();
    case "isoDatetime":
      return z.iso.datetime();
    case "isoDuration":
      return z.iso.duration();
    case "hashMd5":
      return z.hash("md5");
    case "hashSha1":
      return z.hash("sha1");
    case "hashSha256":
      return z.hash("sha256");
    case "hashSha384":
      return z.hash("sha384");
    case "hashSha512":
      return z.hash("sha512");
  }
}

/**
 * Zod 타입 ID로부터 동적으로 Zod 스키마를 로드합니다.
 * 내장 타입(BUILT_IN_TYPE_IDS)은 바로 반환하고,
 * 그 외는 dist 디렉토리에서 ESM으로 import하여 가져옵니다.
 */
export async function getZodTypeById(zodTypeId: string): Promise<z.ZodTypeAny> {
  // 내장 타입 처리
  if (
    /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
      BUILT_IN_TYPE_IDS as readonly string[]
    ).includes(zodTypeId)
  ) {
    const builtInType =
      BUILT_IN_TYPES[
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ zodTypeId as keyof typeof BUILT_IN_TYPES
      ];
    if (!builtInType) {
      throw new Error(`내장 타입 ${zodTypeId}의 스키마가 정의되지 않았습니다`);
    }
    // 내장 스키마는 정의할 때 이미 타입 표식을 걸어 두었습니다.
    return builtInType.schema;
  }

  // 프로젝트에서 정의한 타입 동적 로드
  const modulePath = EntityManager.getModulePath(zodTypeId);
  const moduleAbsPath = path.join(
    Sonamu.apiRootPath,
    runtimePath(`dist/application/${modulePath}.js`),
  );
  const importUrl = createImportUrl(moduleAbsPath);
  const imported = await import(importUrl);

  if (!imported[zodTypeId]) {
    throw new Error(`존재하지 않는 zodTypeId ${zodTypeId}`);
  }
  // `.meta()`는 복제본에 메타를 걸므로 사용자 스키마는 그대로입니다. 복제본은 사용자가 단 description 등을 키별로 물려받습니다.
  const marked: z.ZodTypeAny = imported[zodTypeId].meta({ SonamuType: zodTypeId });
  return marked;
}

/**
 * EntityProp을 Zod 타입으로 변환합니다.
 * 각 prop의 타입에 따라 적절한 Zod validator를 생성합니다.
 */
export async function propToZodType(prop: EntityProp): Promise<z.ZodTypeAny> {
  let zodType: z.ZodTypeAny = z.unknown();
  if (isIntegerSingleProp(prop)) {
    zodType = z.number().int();
  } else if (isIntegerArrayProp(prop)) {
    zodType = z.number().int().array();
  } else if (isBigIntegerSingleProp(prop)) {
    zodType = z.bigint();
  } else if (isBigIntegerArrayProp(prop)) {
    zodType = z.bigint().array();
  } else if (isEnumSingleProp(prop)) {
    zodType = await getZodTypeById(prop.id);
  } else if (isEnumArrayProp(prop)) {
    zodType = (await getZodTypeById(prop.id)).array();
  } else if (isStringSingleProp(prop)) {
    if (prop.zodFormat) {
      zodType = zodFormatToType(prop.zodFormat);
      if (prop.length && "max" in zodType) {
        zodType = /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zodType as z.ZodString
        ).max(prop.length);
      }
    } else if (prop.length) {
      zodType = z.string().max(prop.length);
    } else {
      zodType = z.string();
    }
  } else if (isStringArrayProp(prop)) {
    let elementType: z.ZodType;
    if (prop.zodFormat) {
      elementType = zodFormatToType(prop.zodFormat);
      if (prop.length && "max" in elementType) {
        elementType =
          /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
            elementType as z.ZodString
          ).max(prop.length);
      }
    } else if (prop.length) {
      elementType = z.string().max(prop.length);
    } else {
      elementType = z.string();
    }
    zodType = elementType.array();
  } else if (isNumberSingleProp(prop)) {
    zodType = z.number();
  } else if (isNumberArrayProp(prop)) {
    zodType = z.number().array();
  } else if (isNumericSingleProp(prop)) {
    zodType = z.string();
  } else if (isNumericArrayProp(prop)) {
    zodType = z.string().array();
  } else if (isBooleanSingleProp(prop)) {
    zodType = z.boolean();
  } else if (isBooleanArrayProp(prop)) {
    zodType = z.boolean().array();
  } else if (isDateSingleProp(prop)) {
    zodType = z.date();
  } else if (isDateArrayProp(prop)) {
    zodType = z.date().array();
  } else if (isPlainDateProp(prop)) {
    zodType = z.iso.date();
  } else if (isUuidSingleProp(prop)) {
    zodType = z.uuid();
  } else if (isUuidArrayProp(prop)) {
    zodType = z.uuid().array();
  } else if (isJsonProp(prop)) {
    zodType = await getZodTypeById(prop.id);
  } else if (isSearchTextProp(prop)) {
    zodType = z.string();
  } else if (isVectorSingleProp(prop)) {
    zodType = z.array(z.number());
  } else if (isVectorArrayProp(prop)) {
    zodType = z.array(z.array(z.number()));
  } else if (isVirtualProp(prop)) {
    zodType = await getZodTypeById(prop.id);
  } else if (isRelationProp(prop)) {
    if (isBelongsToOneRelationProp(prop) || (isOneToOneRelationProp(prop) && prop.hasJoinColumn)) {
      // FK 타입을 참조 엔티티 PK 타입에 따라 결정
      const relEntity = EntityManager.get(prop.with);
      const pkType = relEntity.getPkType();
      if (pkType === "string" || pkType === "uuid") {
        zodType = z.string();
      } else {
        zodType = z.number().int();
      }
    }
  } else {
    throw new Error(`prop을 zodType으로 변환하는데 실패 ${prop}}`);
  }

  if (
    /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
      prop as { unsigned?: boolean }
    ).unsigned
  ) {
    zodType = /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
      zodType as z.ZodNumber
    ).nonnegative();
  }
  if (prop.nullable) {
    zodType = zodType.nullable();
  }

  return zodType;
}

/**
 * 생성 코드에 칸 메타를 실을지 정하는 옵션입니다.
 */
export type PropZodTypeDefOptions = {
  /**
   * true이면 칸의 title·description을 `.meta({ title, description })`로 싣습니다.
   * `z.toJSONSchema` 결과에 그대로 나옵니다. 서브셋 스키마에서 켭니다.
   */
  withPropMeta?: boolean;
};

/**
 * 생성 코드의 `.meta()`에 싣는 칸 메타입니다.
 *
 * zod 기본 레지스트리 메타에 평평한 키로 실립니다. `title`·`description`은 zod 표준 키이고,
 * `Sonamu`로 시작하는 키는 Sonamu와 react-components가 읽는 표식입니다.
 */
type PropMeta = {
  /** 칸의 표시 이름 */
  title?: string;
  /** 칸의 뜻 */
  description?: string;
  /** 문자열로 오가는 칸 중 numeric·plainDate 칸 표시. 필터 UI가 읽습니다. */
  SonamuPropType?: "numeric" | "plainDate";
};

/**
 * 칸의 zod 정의 코드 뒤에 붙일 `.meta({...})` 코드를 만듭니다.
 *
 * `.nullable()` 뒤 맨 바깥에 붙여 nullable 칸도 메타가 바깥에 실리게 합니다.
 */
function propMetaCode(
  prop: { title?: string; description?: string },
  options: PropZodTypeDefOptions,
  extraMeta: PropMeta = {},
): string {
  const meta: PropMeta = {};
  if (options.withPropMeta && prop.title) {
    meta.title = prop.title;
  }
  if (options.withPropMeta && prop.description) {
    meta.description = prop.description;
  }
  Object.assign(meta, extraMeta);

  if (Object.keys(meta).length === 0) {
    return "";
  }
  // 값은 자유 문자열이므로 JSON 문자열 리터럴로 출력합니다.
  const entries = Object.entries(meta).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return `.meta({ ${entries.join(", ")} })`;
}

/**
 * EntityProp을 Zod 타입 정의 코드 문자열로 변환합니다.
 */
export function propToZodTypeDef(
  prop: EntityProp,
  injectImportKeys: string[],
  options: PropZodTypeDefOptions = {},
): string {
  let stmt: string;
  if (isIntegerSingleProp(prop)) {
    stmt = `${prop.name}: z.int()`;
  } else if (isIntegerArrayProp(prop)) {
    stmt = `${prop.name}: z.int().array()`;
  } else if (isBigIntegerSingleProp(prop)) {
    stmt = `${prop.name}: z.bigint()`;
  } else if (isBigIntegerArrayProp(prop)) {
    stmt = `${prop.name}: z.bigint().array()`;
  } else if (isEnumSingleProp(prop)) {
    stmt = `${prop.name}: ${prop.id}`;
    injectImportKeys.push(prop.id);
  } else if (isEnumArrayProp(prop)) {
    stmt = `${prop.name}: ${prop.id}.array()`;
    injectImportKeys.push(prop.id);
  } else if (isStringSingleProp(prop)) {
    if (prop.zodFormat) {
      const base = zodFormatToCode(prop.zodFormat);
      if (prop.length) {
        stmt = `${prop.name}: ${base}.max(${prop.length})`;
      } else {
        stmt = `${prop.name}: ${base}`;
      }
    } else if (prop.length) {
      stmt = `${prop.name}: z.string().max(${prop.length})`;
    } else {
      stmt = `${prop.name}: z.string()`;
    }
  } else if (isStringArrayProp(prop)) {
    if (prop.zodFormat) {
      const base = zodFormatToCode(prop.zodFormat);
      if (prop.length) {
        stmt = `${prop.name}: ${base}.max(${prop.length}).array()`;
      } else {
        stmt = `${prop.name}: ${base}.array()`;
      }
    } else if (prop.length) {
      stmt = `${prop.name}: z.string().max(${prop.length}).array()`;
    } else {
      stmt = `${prop.name}: z.string().array()`;
    }
  } else if (isNumberSingleProp(prop)) {
    stmt = `${prop.name}: z.number()`;
  } else if (isNumberArrayProp(prop)) {
    stmt = `${prop.name}: z.number().array()`;
  } else if (isNumericSingleProp(prop)) {
    stmt = `${prop.name}: z.string()`;
  } else if (isNumericArrayProp(prop)) {
    stmt = `${prop.name}: z.string().array()`;
  } else if (isDateSingleProp(prop)) {
    stmt = `${prop.name}: z.date()`;
  } else if (isDateArrayProp(prop)) {
    stmt = `${prop.name}: z.date().array()`;
  } else if (isPlainDateProp(prop)) {
    stmt = `${prop.name}: z.iso.date()`;
  } else if (isBooleanSingleProp(prop)) {
    stmt = `${prop.name}: z.boolean()`;
  } else if (isBooleanArrayProp(prop)) {
    stmt = `${prop.name}: z.boolean().array()`;
  } else if (isUuidSingleProp(prop)) {
    stmt = `${prop.name}: z.uuid()`;
  } else if (isUuidArrayProp(prop)) {
    stmt = `${prop.name}: z.uuid().array()`;
  } else if (isJsonProp(prop)) {
    // 내장 타입인 경우 스키마 이름으로 변환
    if (
      /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
        BUILT_IN_TYPE_IDS as readonly string[]
      ).includes(prop.id)
    ) {
      const schemaName = prop.id === "SonamuFile" ? "SonamuFileSchema" : "SonamuFileArraySchema";
      stmt = `${prop.name}: ${schemaName}`;
      injectImportKeys.push(schemaName);
    } else {
      stmt = `${prop.name}: ${prop.id}`;
      injectImportKeys.push(prop.id);
    }
  } else if (isSearchTextProp(prop)) {
    stmt = `${prop.name}: z.string()`;
  } else if (isVectorSingleProp(prop)) {
    stmt = `${prop.name}: z.array(z.number())`;
  } else if (isVectorArrayProp(prop)) {
    stmt = `${prop.name}: z.array(z.array(z.number()))`;
  } else if (isTsVectorProp(prop)) {
    stmt = `${prop.name}: z.string()`;
  } else if (isVirtualProp(prop)) {
    stmt = `${prop.name}: ${prop.id}`;
    injectImportKeys.push(prop.id);
  } else if (isRelationProp(prop)) {
    if (isBelongsToOneRelationProp(prop) || (isOneToOneRelationProp(prop) && prop.hasJoinColumn)) {
      // FK Zod 타입을 참조 엔티티 PK 타입에 따라 결정
      const relEntity = EntityManager.get(prop.with);
      const pkType = relEntity.getPkType();
      if (pkType === "string" || pkType === "uuid") {
        stmt = `${prop.name}_id: z.string()`;
      } else {
        stmt = `${prop.name}_id: z.int()`;
      }
    } else {
      // 그외 relation 케이스 제외
      return `// ${prop.name}: ${prop.relationType} ${prop.with}`;
    }
  } else {
    return "// unable to resolve";
  }

  if (
    /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
      prop as { unsigned?: boolean }
    ).unsigned
  ) {
    stmt += ".nonnegative()";
  }
  if (prop.nullable) {
    stmt += ".nullable()";
  }

  // numeric·plainDate 타입의 경우 nullable 이후에 meta 추가 (메타데이터가 최상위 레벨에 있어야 함)
  const propTypeMeta: PropMeta =
    isNumericSingleProp(prop) || isNumericArrayProp(prop)
      ? { SonamuPropType: "numeric" }
      : isPlainDateProp(prop)
        ? { SonamuPropType: "plainDate" }
        : {};
  stmt += propMetaCode(prop, options, propTypeMeta);

  return `${stmt},`;
}

/**
 * EntityPropNode를 Zod 타입 정의 코드 문자열로 변환합니다.
 * plain, array, object 노드 타입을 재귀적으로 처리하여 중첩 구조를 지원합니다.
 */
export function propNodeToZodTypeDef(
  propNode: EntityPropNode,
  injectImportKeys: string[],
  options: PropZodTypeDefOptions = {},
): string {
  if (propNode.nodeType === "plain") {
    return propToZodTypeDef(propNode.prop, injectImportKeys, options);
  } else if (propNode.nodeType === "array") {
    return [
      propNode.prop ? `${propNode.prop.name}: ` : "",
      "z.array(z.object({",
      propNode.children
        .map((childPropNode) => propNodeToZodTypeDef(childPropNode, injectImportKeys, options))
        .join("\n"),
      "",
      `}))${propNode.prop ? propMetaCode(propNode.prop, options) : ""},`,
    ].join("\n");
  } else if (propNode.nodeType === "object") {
    return [
      propNode.prop ? `${propNode.prop.name}: ` : "",
      "z.object({",
      propNode.children
        .map((childPropNode) => propNodeToZodTypeDef(childPropNode, injectImportKeys, options))
        .join("\n"),
      "",
      `})${propNode.prop?.nullable ? ".nullable()" : ""}${propNode.prop ? propMetaCode(propNode.prop, options) : ""},`,
    ].join("\n");
  } else {
    throw Error;
  }
}

export function zodTypeToTsTypeDef(zt: z.ZodType): string {
  switch (zt.def.type) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "null":
    case "undefined":
    case "any":
    case "unknown":
    case "never":
      return zt.def.type;
    case "date":
      return "Date";
    case "nullable":
      return `${zodTypeToTsTypeDef(/* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (zt as AnyZodNullable).def.innerType)} | null`;
    case "default":
      return zodTypeToTsTypeDef(
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as AnyZodDefault
        ).def.innerType,
      );
    case "record": {
      const recordType =
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ zt as AnyZodRecord;
      const keyType = zodTypeToTsTypeDef(recordType.def.keyType);
      const valueType = zodTypeToTsTypeDef(recordType.def.valueType);
      if (recordType.def.partial) {
        return `Partial<Record<${keyType}, ${valueType}>>`;
      }
      return `{ [ key: ${keyType} ]: ${valueType}}`;
    }
    case "literal":
      return Array.from(
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as z.ZodLiteral
        ).values,
      )
        .map((value) => {
          if (isStringValue(value)) {
            return `"${value}"`;
          }

          if (value === null) {
            return `null`;
          }

          if (value === undefined) {
            return `undefined`;
          }

          return `${value}`;
        })
        .join(" | ");
    case "union":
      return `${
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as AnyZodUnion
        ).options
          .map((option) => zodTypeToTsTypeDef(option))
          .join(" | ")
      }`;
    case "enum":
      return `${/* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (zt as z.ZodEnum).options.map((val) => `"${val}"`).join(" | ")}`;
    case "array":
      return `${zodTypeToTsTypeDef(/* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (zt as AnyZodArray).element)}[]`;
    case "object": {
      const objectFields = /* SAFETY: Zod의 object 판별 분기가 객체 필드 계약을 보장한다. */ (
        zt as AnyZodObject
      )["shape"];
      return [
        "{",
        ...Object.keys(objectFields).map((key) => {
          if (objectFields[key].def.type === "optional") {
            return `${key}?: ${zodTypeToTsTypeDef(objectFields[key].def.innerType)},`;
          } else {
            return `${key}: ${zodTypeToTsTypeDef(objectFields[key])},`;
          }
        }),
        "}",
      ].join("\n");
    }
    case "optional":
      return `${zodTypeToTsTypeDef(/* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (zt as AnyZodOptional).def.innerType)} | undefined`;
    case "template_literal": {
      const def = /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
        zt as AnyZodTemplateLiteral
      ).def;

      // 빈 template literal은 string으로 폴백
      if (!def.parts || def.parts.length === 0) {
        return "string";
      }

      // 각 part를 TypeScript 타입 문자열로 변환
      const parts = def.parts.map((part) => {
        // 리터럴 값 (string, number, boolean, null, undefined)
        if (isStringValue(part)) {
          return `${part}`;
        }

        // ZodType - 재귀적으로 변환
        if (part && isObjectValue(part) && part instanceof z.ZodType) {
          const innerType = zodTypeToTsTypeDef(
            /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ part as z.ZodType,
          );
          return `$\{${innerType}}`;
        }

        // 폴백
        return `\${string}`;
      });

      return `\`${parts.join("")}\``;
    }
    case "file":
      return "File";
    default:
      throw new Error(`처리되지 않은 ZodType ${zt.def.type}`);
  }
}

/**
 * 정의를 아직 모르는 커스텀 타입의 자리에 넣을 Zod 코드를 만듭니다.
 * sync가 프로젝트 코드를 불러오기 전에 쓰는 스키마 임시본에서 씁니다.
 */
export function placeholderTypeToZodCode(typeId: string): string {
  return `z.unknown().meta({ SonamuType: ${JSON.stringify(typeId)} })`;
}

/**
 * 스키마 임시본의 자리표시자이면 types 모듈에서 읽은 실제 타입을 반환합니다.
 * 임시본을 import한 타입으로 최종 생성물을 만들 때 자리표시자가 결과에 남지 않게 합니다.
 */
export function resolvePlaceholderType(zodType: z.ZodUnknown): z.ZodType | undefined {
  const typeId = getSonamuType(zodType);
  if (typeId === undefined) {
    return undefined;
  }
  const resolvedType = EntityManager.typeSchemas.get(typeId);
  // 실제 정의도 z.unknown()이면 바꿀 것이 없습니다. 같은 표식이 달려 있으면 자기 자신을 끝없이 다시 찾습니다.
  return resolvedType?.def.type === "unknown" ? undefined : resolvedType;
}

/**
 * Zod 타입 인스턴스를 해당하는 Zod 코드 문자열로 변환합니다.
 */
export function zodTypeToZodCode(zt: z.ZodType, injectImportKeys: string[] = []): string {
  const builtInSchemaName = getBuiltInSchemaName(zt);
  if (builtInSchemaName) {
    injectImportKeys.push(builtInSchemaName);
    return builtInSchemaName;
  }

  switch (zt.def.type) {
    case "string":
      return "z.string()";
    case "number":
      return "z.number()";
    case "bigint":
      return "z.bigint()";
    case "boolean":
      return "z.boolean()";
    case "date":
      return "z.date()";
    case "null":
      return "z.null()";
    case "undefined":
      return "z.undefined()";
    case "any":
      return "z.any()";
    case "unknown": {
      const resolvedType = resolvePlaceholderType(
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ zt as z.ZodUnknown,
      );
      return resolvedType ? zodTypeToZodCode(resolvedType, injectImportKeys) : "z.unknown()";
    }
    case "never":
      return "z.never()";
    case "nullable":
      return `${zodTypeToZodCode(/* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (zt as AnyZodNullable).def.innerType, injectImportKeys)}.nullable()`;
    case "default": {
      const zDefaultDef =
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as AnyZodDefault
        ).def;
      return `${zodTypeToZodCode(zDefaultDef.innerType, injectImportKeys)}.default(${zDefaultDef.defaultValue})`;
    }
    case "record": {
      const zRecordDef =
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as AnyZodRecord
        ).def;
      const recordFn = zRecordDef.partial ? "partialRecord" : "record";
      return `z.${recordFn}(${zodTypeToZodCode(zRecordDef.keyType, injectImportKeys)}, ${zodTypeToZodCode(
        zRecordDef.valueType,
        injectImportKeys,
      )})`;
    }
    case "literal": {
      const items = Array.from(
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as z.ZodLiteral<string | number>
        ).values,
      ).map((value) => {
        if (isStringValue(value)) {
          return `"${value}"`;
        }

        if (value === null) {
          return `null`;
        }

        if (value === undefined) {
          return `undefined`;
        }

        return `${value}`;
      });

      if (items.length === 1) {
        return `z.literal(${items[0]})`;
      }
      return `z.literal([${items.join(", ")}])`;
    }
    case "union":
      return `z.union([${
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as AnyZodUnion
        ).def.options
          .map((option: z.ZodType) => zodTypeToZodCode(option, injectImportKeys))
          .join(",")
      }])`;
    case "enum":
      // NOTE: z.enum(["A", "B"])도 z.enum({ A: "A", B: "B" })로 처리됨.
      return `z.enum({${Object.entries(
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as z.ZodEnum
        ).def.entries,
      )
        .map(([key, val]) => (isStringValue(val) ? `${key}: "${val}"` : `${key}: ${val}`))
        .join(", ")}})`;
    case "array":
      return `z.array(${zodTypeToZodCode(/* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (zt as z.ZodArray<z.ZodType>).def.element, injectImportKeys)})`;
    case "object": {
      const objectFields = /* SAFETY: Zod의 object 판별 분기가 객체 필드 계약을 보장한다. */ (
        zt as AnyZodObject
      )["shape"];
      return [
        "z.object({",
        ...Object.keys(objectFields).map(
          (key) => `${key}: ${zodTypeToZodCode(objectFields[key], injectImportKeys)},`,
        ),
        "})",
      ].join("\n");
    }
    case "optional":
      return `${zodTypeToZodCode(/* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (zt as z.ZodOptional<z.ZodType>).def.innerType, injectImportKeys)}.optional()`;
    case "file":
      return `z.file()`;
    case "template_literal": {
      const def = /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
        zt as AnyZodTemplateLiteral
      ).def;

      // 빈 template literal
      if (!def.parts || def.parts.length === 0) {
        return "z.templateLiteral([])";
      }

      // 각 part를 Zod 코드 문자열로 변환
      const parts = def.parts.map((part) => {
        // 문자열 리터럴
        if (isStringValue(part)) {
          return `"${part}"`;
        }
        // ZodType - 재귀적으로 변환
        if (part && isObjectValue(part) && part instanceof z.ZodType) {
          return zodTypeToZodCode(
            /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ part as z.ZodType,
            injectImportKeys,
          );
        }

        // 폴백
        return "z.string()";
      });

      return `z.templateLiteral([${parts.join(", ")}])`;
    }
    case "intersection": {
      const zIntersectionDef =
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zt as z.ZodIntersection<z.ZodType, z.ZodType>
        ).def;
      return `z.intersection(${zodTypeToZodCode(
        zIntersectionDef.left,
        injectImportKeys,
      )}, ${zodTypeToZodCode(zIntersectionDef.right, injectImportKeys)})`;
    }
    default:
      throw new Error(`처리되지 않은 ZodType ${zt.def.type}`);
  }
}

/**
 * Zod 타입을 UI 렌더링에 사용할 수 있는 RenderingNode로 변환합니다.
 * 재귀적으로 중첩된 타입들을 처리합니다.
 */
export function zodTypeToRenderingNode(
  zodType: z.ZodTypeAny,
  baseKey: string = "root",
): RenderingNode {
  const def = {
    name: baseKey,
    label: inflection.camelize(baseKey, false),
    zodType,
  };

  /**
   * 케이스 처리 순서
   *
   * 1. 특수 케이스 (Sonamu 타입 표식 기반)
   *    - SonamuFile/SonamuFile[] : z.object/z.array이지만 파일 업로드용 내장 타입
   *
   * 2. 일반 케이스 (instanceof 기반)
   *    - z.ZodObject : 일반 객체
   *    - z.ZodArray : 일반 배열
   *      - vector : z.array(z.number)이지만 네이밍 기반으로 벡터 임베딩
   *      - 일반 배열 : 그 외
   *    - z.ZodUnion, z.ZodOptional, z.ZodNullable : 유틸리티 타입
   *    - 기타 : resolveRenderType()으로 처리
   */

  // 특수 케이스: SonamuFile[] 타입 감지
  if (getSonamuType(zodType) === "SonamuFile[]") {
    return { ...def, renderType: "json-sonamufile-array" };
  }

  // 특수 케이스: SonamuFile 단일 타입 감지
  if (getSonamuType(zodType) === "SonamuFile") {
    return { ...def, renderType: "json-sonamufile" };
  }

  // 일반 케이스: ZodObject 체크
  if (zodType instanceof z.ZodObject) {
    const columnKeys = Object.keys(zodType["shape"]);
    const children = columnKeys.map((key) => {
      const innerType = zodType["shape"][key];
      return zodTypeToRenderingNode(innerType, key);
    });
    return {
      ...def,
      renderType: "object",
      children,
    };
  } else if (zodType instanceof z.ZodArray) {
    const innerType =
      /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
        zodType as z.ZodArray<z.ZodTypeAny>
      ).def.element;
    // vector 타입 판별: number 배열이면서 embedding, vector 등의 이름을 가진 경우
    if (
      innerType instanceof z.ZodNumber &&
      (baseKey.includes("embedding") || baseKey.includes("vector"))
    ) {
      return {
        ...def,
        renderType: "vector",
      };
    }
    return {
      ...def,
      renderType: "array",
      element: zodTypeToRenderingNode(innerType, baseKey),
    };
  } else if (zodType instanceof z.ZodUnion) {
    const optionNodes =
      /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
        zodType as z.ZodUnion<z.ZodType[]>
      ).def.options.map((opt) => zodTypeToRenderingNode(opt, baseKey));
    // TODO: ZodUnion이 들어있는 경우 핸들링
    return optionNodes[0];
  } else if (zodType instanceof z.ZodOptional) {
    return {
      ...zodTypeToRenderingNode(
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zodType as z.ZodOptional<z.ZodType>
        ).def.innerType,
        baseKey,
      ),
      optional: true,
    };
  } else if (zodType instanceof z.ZodNullable) {
    return {
      ...zodTypeToRenderingNode(
        /* SAFETY: 선행 Zod 종류 분기와 템플릿 입력 계약이 이 값의 타입을 보장한다. */ (
          zodType as z.ZodNullable<z.ZodType>
        ).def.innerType,
        baseKey,
      ),
      nullable: true,
    };
  } else {
    return {
      ...def,
      renderType: resolveRenderType(baseKey, zodType),
    };
  }
}

/**
 * Zod 타입과 키 이름으로부터 적절한 RenderType을 결정합니다.
 */
function resolveRenderType(key: string, zodType: z.ZodTypeAny): RenderingNode["renderType"] {
  if (zodType instanceof z.ZodDate) {
    return "datetime";
  } else if (zodType instanceof z.core.$ZodString) {
    // NOTE: z.ZodString으로 비교하면 z.url(), z.email() 등의 타입에서 문제가 생기므로 z.core.$ZodString으로 비교함
    // FIXME: email이나 url 타입 등에 대한 처리가 필요함
    if (zodType instanceof z.ZodISODate) {
      return "string-date";
    } else if (key === "id") {
      return "string-id";
    } else if (key.endsWith("_id")) {
      return "string-fk_id";
    } else {
      return "string-plain";
    }
  } else if (zodType instanceof z.ZodNumber) {
    if (key === "id") {
      return "number-id";
    } else if (key.endsWith("_id")) {
      return "number-fk_id";
    } else {
      return "number-plain";
    }
  } else if (zodType instanceof z.ZodBoolean) {
    return "boolean";
  } else if (zodType instanceof z.ZodEnum) {
    return "enums";
  } else if (zodType instanceof z.ZodRecord) {
    return "record";
  } else if (zodType instanceof z.ZodAny || zodType instanceof z.ZodUnknown) {
    return "string-plain";
  } else if (zodType instanceof z.ZodUnion) {
    return "string-plain";
  } else if (zodType instanceof z.ZodLiteral) {
    return "string-plain";
  } else if (zodType instanceof z.ZodTemplateLiteral) {
    return "string-plain";
  } else if (zodType.def.type === "custom") {
    return "object";
  } else {
    throw new Error(`타입 파싱 불가 ${key} ${zodType.def.type}`);
  }
}
