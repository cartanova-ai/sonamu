import { execSync } from "child_process";
import fs from "fs";
import path from "path";

import { type JsRowCell, Workbook } from "@sheetkit/node";
import ts from "@typescript/typescript6";

import { Sonamu } from "../api/sonamu";
import { formatCode } from "../code-formatting";
import { EntityManager } from "../entity/entity-manager";
import { BadRequestException } from "../exceptions/so-exceptions";
import { isStringValue } from "../utils/runtime-value";
import { SD } from "./sd";
import {
  type DictEntry,
  type DictionaryResult,
  type DictionaryRow,
  type EntityKeyInfo,
  type I18nConfig,
  type ImportResult,
  type UsageResult,
} from "./types";

/**
 * 0-based 컬럼 인덱스를 엑셀 컬럼 문자로 변환 (0 -> "A", 25 -> "Z", 26 -> "AA")
 */
function colLetter(index: number): string {
  let result = "";
  let n = index;
  while (n >= 0) {
    result = String.fromCharCode(65 + (n % 26)) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

/**
 * Excel 행 셀을 사전 값 문자열로 읽습니다.
 *
 * SheetKit 0.5.1과 같은 결과를 유지합니다.
 * - 문자열 셀은 그 값을 그대로 씁니다.
 * - 수식 셀은 캐시된 결과가 아니라 수식 텍스트를 씁니다. SheetKit 1.0.1은 수식 텍스트를
 *   `value`와 `formula` 객체에 함께 주며, `value`가 없을 때는 `formula` 객체의 텍스트를 씁니다.
 * - 숫자·날짜·불리언 셀은 빈 문자열로 둡니다. 객체 값을 문자열로 바꾸면
 *   "[object Object]" 같은 값이 사전에 들어가므로 변환하지 않습니다.
 */
function readCellText(cell: JsRowCell | undefined): string {
  if (cell === undefined) {
    return "";
  }
  if (isStringValue(cell.value)) {
    return cell.value;
  }
  if (cell.valueType === "formula" && cell.formula !== undefined) {
    return cell.formula.formula;
  }
  return "";
}

/** 사전 함수 값에서 부를 수 있는 헬퍼. generateProjectDict가 이 이름들의 import를 만든다. */
const DICT_HELPER_NAMES = new Set(["plural", "josa", "format"]);

/** 프로토타입 체인을 따라 Function 생성자 등에 닿을 수 있어 접근을 막는 프로퍼티 이름 */
const FORBIDDEN_PROPERTY_NAMES = new Set([
  "constructor",
  "prototype",
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

/** 매개변수 값에 대해 부를 수 있는 원시 값 메서드. 앱 객체의 임의 메서드 호출은 막는다. */
const SAFE_METHOD_NAMES = new Set([
  "join",
  "padEnd",
  "padStart",
  "slice",
  "substring",
  "toFixed",
  "toLocaleDateString",
  "toLocaleString",
  "toLocaleTimeString",
  "toLowerCase",
  "toString",
  "toUpperCase",
  "trim",
]);

const SAFE_BINARY_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

const SAFE_PREFIX_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.PlusToken,
]);

/**
 * 소스 안에 주석이 있는지 확인합니다.
 * 주석은 항상 어떤 토큰의 앞쪽 trivia에 들어가므로, 모든 말단 토큰의 앞쪽 trivia가 공백뿐인지 봅니다.
 */
function hasComment(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  const children = node.getChildren(sourceFile);
  if (children.length === 0) {
    const trivia = sourceFile.text.slice(node.pos, node.getStart(sourceFile));
    return !/^\s*$/.test(trivia);
  }
  return children.some((child) => hasComment(child, sourceFile));
}

/**
 * 사전 함수 값의 화살표 함수가 허용된 템플릿 형식인지 확인합니다.
 * 블록 본문·async·기본값·구조 분해·나머지 매개변수와 헬퍼 이름을 가리는 매개변수는 받지 않습니다.
 */
function isSafeDictArrowFunction(fn: ts.ArrowFunction, outerScope: ReadonlySet<string>): boolean {
  if ((fn.modifiers?.length ?? 0) > 0 || fn.typeParameters !== undefined || ts.isBlock(fn.body)) {
    return false;
  }
  const scope = new Set(outerScope);
  for (const param of fn.parameters) {
    if (
      !ts.isIdentifier(param.name) ||
      param.initializer !== undefined ||
      param.dotDotDotToken !== undefined ||
      (param.modifiers?.length ?? 0) > 0 ||
      DICT_HELPER_NAMES.has(param.name.text)
    ) {
      return false;
    }
    // 타입 주석은 런타임에 지워지므로 검사하지 않습니다.
    scope.add(param.name.text);
  }
  return isSafeDictExpression(fn.body, scope);
}

/**
 * 사전 함수 본문의 표현식이 허용 목록 안의 구문과 식별자만 쓰는지 확인합니다.
 * 식별자는 매개변수와 plural/josa/format 헬퍼만 참조할 수 있습니다.
 */
function isSafeDictExpression(node: ts.Expression, scope: ReadonlySet<string>): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
      return true;
  }
  if (ts.isIdentifier(node)) {
    return scope.has(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    return node.templateSpans.every((span) => isSafeDictExpression(span.expression, scope));
  }
  if (ts.isParenthesizedExpression(node) || ts.isTypeOfExpression(node)) {
    return isSafeDictExpression(node.expression, scope);
  }
  if (ts.isConditionalExpression(node)) {
    return (
      isSafeDictExpression(node.condition, scope) &&
      isSafeDictExpression(node.whenTrue, scope) &&
      isSafeDictExpression(node.whenFalse, scope)
    );
  }
  if (ts.isBinaryExpression(node)) {
    return (
      SAFE_BINARY_OPERATORS.has(node.operatorToken.kind) &&
      isSafeDictExpression(node.left, scope) &&
      isSafeDictExpression(node.right, scope)
    );
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return SAFE_PREFIX_OPERATORS.has(node.operator) && isSafeDictExpression(node.operand, scope);
  }
  if (ts.isPropertyAccessExpression(node)) {
    return (
      ts.isIdentifier(node.name) &&
      !FORBIDDEN_PROPERTY_NAMES.has(node.name.text) &&
      isSafeDictExpression(node.expression, scope)
    );
  }
  if (ts.isCallExpression(node)) {
    return (
      node.typeArguments === undefined &&
      isSafeDictCallee(node.expression, scope) &&
      node.arguments.every((arg) => isSafeDictExpression(arg, scope))
    );
  }
  if (ts.isObjectLiteralExpression(node)) {
    // plural(n, { one: ..., other: ... }) 옵션 객체
    return node.properties.every(
      (prop) =>
        ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) ||
          ts.isStringLiteral(prop.name) ||
          ts.isNumericLiteral(prop.name)) &&
        prop.name.text !== "__proto__" &&
        isSafeDictExpression(prop.initializer, scope),
    );
  }
  if (ts.isArrowFunction(node)) {
    // plural의 other: (n) => ... 처럼 중첩된 화살표 함수
    return isSafeDictArrowFunction(node, scope);
  }
  return false;
}

/**
 * 호출 대상이 plural/josa, format.<메서드>, 또는 안전한 원시 값 메서드인지 확인합니다.
 */
function isSafeDictCallee(callee: ts.Expression, scope: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(callee)) {
    return callee.text === "plural" || callee.text === "josa";
  }
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.name)) {
    return false;
  }
  const methodName = callee.name.text;
  if (FORBIDDEN_PROPERTY_NAMES.has(methodName)) {
    return false;
  }
  if (ts.isIdentifier(callee.expression) && callee.expression.text === "format") {
    return true;
  }
  return SAFE_METHOD_NAMES.has(methodName) && isSafeDictExpression(callee.expression, scope);
}

/**
 * Sonamu Dictionary 관리 클래스
 * i18n 딕셔너리의 CRUD 및 Excel import/export를 담당합니다.
 */
export class SonamuDictionary {
  /**
   * TypeScript Compiler API를 사용하여 dict 파일 파싱
   *
   * 지원 패턴:
   * - export default { ... } as const;
   * - export default defineLocale({ ... });
   * - 문자열 값: "key": "value" 또는 key: `value`
   * - 함수 값: "key": (param: Type) => `template`
   */
  parseDictFile(filePath: string): DictEntry[] {
    const content = fs.readFileSync(filePath, "utf-8");
    const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);

    const entries: DictEntry[] = [];

    ts.forEachChild(sourceFile, (node) => {
      if (ts.isExportAssignment(node)) {
        const objectLiteral = this.unwrapToObjectLiteral(node.expression);
        if (objectLiteral) {
          this.extractEntriesFromObject(objectLiteral, sourceFile, entries);
        }
      }
    });

    return entries;
  }

  /**
   * 파일에서 특정 이름의 const 선언을 찾아 ObjectLiteral 파싱
   * 예: const entityLabels = { ... } as const;
   */
  parseConstObjectDeclaration(filePath: string, varName: string): DictEntry[] {
    const content = fs.readFileSync(filePath, "utf-8");
    const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);

    const entries: DictEntry[] = [];

    ts.forEachChild(sourceFile, (node) => {
      if (ts.isVariableStatement(node)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === varName && decl.initializer) {
            const objectLiteral = this.unwrapToObjectLiteral(decl.initializer);
            if (objectLiteral) {
              this.extractEntriesFromObject(objectLiteral, sourceFile, entries);
            }
          }
        }
      }
    });

    return entries;
  }

  /**
   * 사전 값 문자열을 함수로 출력해도 되는지 판별합니다.
   *
   * Excel import와 사전 편집 API의 값은 외부 입력이므로, generateProjectDict가 원문 그대로
   * TS 소스에 쓰는 함수 값은 엄격하게 검사합니다. 아래를 모두 만족할 때만 true이고,
   * 그 밖의 값은 false가 되어 문자열 리터럴로 저장됩니다.
   * - 문법 오류·주석 없이 전체가 화살표 함수 표현식 하나
   * - 매개변수는 기본값 없는 단순 식별자, 본문은 블록이 아닌 표현식
   * - 본문은 리터럴, 템플릿 리터럴, 매개변수, plural/josa/format 헬퍼, 안전한 연산자와 메서드만 사용
   */
  isExpressionFunction(code: string): boolean {
    // 빈 문자열이나 공백만 있는 경우
    if (!code.trim()) {
      return false;
    }

    const sourceFile = ts.createSourceFile(
      "dict-value.ts",
      code,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const [statement, ...rest] = sourceFile.statements;
    if (
      statement === undefined ||
      rest.length > 0 ||
      !ts.isExpressionStatement(statement) ||
      // 세미콜론 등 표현식 뒤에 붙은 토큰이 없어야 한다
      statement.end !== statement.expression.end ||
      !ts.isArrowFunction(statement.expression)
    ) {
      return false;
    }

    const { diagnostics } = ts.transpileModule(code, { reportDiagnostics: true });
    if ((diagnostics?.length ?? 0) > 0 || hasComment(sourceFile, sourceFile)) {
      return false;
    }

    return isSafeDictArrowFunction(statement.expression, new Set());
  }

  /**
   * export default 표현식에서 ObjectLiteralExpression 추출
   * - as const 처리
   * - defineLocale({ ... }) 호출 처리
   */
  private unwrapToObjectLiteral(expr: ts.Expression): ts.ObjectLiteralExpression | null {
    // as const 처리
    if (ts.isAsExpression(expr)) {
      return this.unwrapToObjectLiteral(expr.expression);
    }
    // 직접 객체 리터럴
    if (ts.isObjectLiteralExpression(expr)) {
      return expr;
    }
    // defineLocale({ ... }) 호출
    if (ts.isCallExpression(expr)) {
      const firstArg = expr.arguments[0];
      if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
        return firstArg;
      }
    }
    return null;
  }

  /**
   * ObjectLiteralExpression에서 DictEntry 추출
   */
  private extractEntriesFromObject(
    objectLiteral: ts.ObjectLiteralExpression,
    sourceFile: ts.SourceFile,
    entries: DictEntry[],
  ): void {
    for (const prop of objectLiteral.properties) {
      const entry = this.extractDictEntry(prop, sourceFile);
      if (entry) {
        entries.push(entry);
      }
    }
  }

  /**
   * PropertyName에서 키 문자열 추출
   * - 문자열 리터럴: "key"
   * - 식별자: key (unquoted)
   */
  private getPropertyKey(name: ts.PropertyName): string | null {
    if (ts.isStringLiteral(name)) {
      return name.text;
    }
    if (ts.isIdentifier(name)) {
      return name.text;
    }
    return null;
  }

  /**
   * 프로퍼티에서 DictEntry 추출
   * - 문자열: 실제 문자열 값
   * - 함수: 원본 소스 (여러 줄은 한 줄로 정규화)
   */
  private extractDictEntry(
    prop: ts.ObjectLiteralElementLike,
    sourceFile: ts.SourceFile,
  ): DictEntry | null {
    if (!ts.isPropertyAssignment(prop)) {
      return null;
    }

    const key = this.getPropertyKey(prop.name);
    if (!key) return null;

    const init = prop.initializer;

    // 화살표 함수
    if (ts.isArrowFunction(init)) {
      const funcText = init.getText(sourceFile);
      const normalized = funcText.replace(/\s*\n\s*/g, " ").trim();
      return { key, value: normalized, isFunction: true };
    }

    // 문자열 리터럴
    if (ts.isStringLiteral(init)) {
      return { key, value: init.text, isFunction: false };
    }

    // 템플릿 리터럴 (변수 없음)
    if (ts.isNoSubstitutionTemplateLiteral(init)) {
      return { key, value: init.text, isFunction: false };
    }

    // 기타 (예: 함수 표현식)
    return {
      key,
      value: init.getText(sourceFile),
      isFunction: ts.isFunctionExpression(init),
    };
  }

  /**
   * 프로젝트의 i18n dict 파일 경로를 반환합니다.
   * @param locale - 로케일 (ko, en 등)
   * @param target - 타겟 디렉토리 (api, web, app)
   */
  getProjectDictPath(locale: string, target: "api" | "web" | "app" = "api"): string {
    const dir = target === "api" ? Sonamu.config.api.dir : target;
    return path.join(Sonamu.appRootPath, dir, "src", "i18n", `${locale}.ts`);
  }

  /**
   * sonamu 내장 dict 파일 경로를 반환합니다.
   */
  private getSonamuDictPath(locale: string): string {
    const packageRoot = path.resolve(import.meta.dirname, "..", "..");
    return path.join(packageRoot, "src", "dict", `${locale}.ts`);
  }

  /**
   * 필요한 dict 키가 프로젝트에 존재하는지 확인하고, 없으면 추가합니다.
   * defaultLocale에만 추가하며, 다른 locale은 사용자가 직접 번역해야 합니다.
   *
   * @param requiredKeys - 필요한 키 목록
   * @param target - 타겟 디렉토리 (api, web, app)
   * @returns 추가된 키 목록
   */
  async ensureDictKeys(
    requiredKeys: string[],
    target: "api" | "web" | "app" = "api",
  ): Promise<string[]> {
    const { defaultLocale } = Sonamu.config.i18n;
    const projectDictPath = this.getProjectDictPath(defaultLocale, target);

    // 프로젝트 dict 파일이 없으면 아무것도 하지 않음
    if (!fs.existsSync(projectDictPath)) {
      return [];
    }

    // 프로젝트 dict에서 기존 키 파싱
    const projectEntries = this.parseDictFile(projectDictPath);
    const existingKeys = new Set(projectEntries.map((e) => e.key));

    // 누락된 키 찾기
    const missingKeys = requiredKeys.filter((key) => !existingKeys.has(key));

    if (missingKeys.length === 0) {
      return [];
    }

    // sonamu dict에서 기본값 가져오기
    const sonamuDictPath = this.getSonamuDictPath(defaultLocale);
    if (!fs.existsSync(sonamuDictPath)) {
      return [];
    }

    const sonamuEntries = this.parseDictFile(sonamuDictPath);
    const sonamuDict = new Map(sonamuEntries.map((e) => [e.key, e]));

    // 추가할 엔트리 생성
    const entriesToAdd = missingKeys
      .map((key) => sonamuDict.get(key))
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);

    if (entriesToAdd.length === 0) {
      return [];
    }

    // 프로젝트 dict 파일에 추가
    await this.appendEntriesToDictFile(projectDictPath, entriesToAdd, defaultLocale, true);

    return entriesToAdd.map((e) => e.key);
  }

  /**
   * dict 파일에 엔트리를 추가합니다.
   * 기존 파일을 파싱하고, 새 엔트리를 추가한 뒤, 전체 파일을 재생성합니다.
   */
  private async appendEntriesToDictFile(
    filePath: string,
    entries: DictEntry[],
    locale: string,
    isDefaultLocale: boolean,
  ): Promise<void> {
    // 기존 entries 파싱
    const existingEntries = this.parseDictFile(filePath);

    // 새 entries 추가
    for (const entry of entries) {
      existingEntries.push(entry);
    }

    // 파일 재생성
    const content = this.generateProjectDict(locale, existingEntries, isDefaultLocale);
    const formatted = await formatCode(content, filePath);
    fs.writeFileSync(filePath, formatted, "utf-8");
  }

  /**
   * 함수 값들에서 사용되는 헬퍼 함수를 감지합니다.
   */
  private detectUsedHelpers(entries: DictEntry[]) {
    const functionEntries = entries.filter((e) => e.isFunction);
    const helpers: string[] = [];

    for (const helper of ["plural", "josa"]) {
      // 함수명이 단어 경계로 사용되는지 확인 (예: plural( 또는 plural,)
      const pattern = new RegExp(`\\b${helper}\\s*\\(`);
      if (functionEntries.some((e) => pattern.test(e.value))) {
        helpers.push(helper);
      }
    }

    // format 사용 여부 별도 감지 (format.number(...), format.date(...) 등)
    const formatPattern = /\bformat\.\w+\s*\(/;
    const usesFormat = functionEntries.some((e) => formatPattern.test(e.value));

    return { helpers, usesFormat };
  }

  /**
   * Project dict 파일 생성
   */
  generateProjectDict(locale: string, entries: DictEntry[], isDefaultLocale: boolean): string {
    // key 알파벳 순 정렬
    const sorted = [...entries].toSorted((a, b) => a.key.localeCompare(b.key));

    const lines: string[] = [];

    // 함수 값에서 사용되는 헬퍼 함수 감지
    const { helpers, usesFormat } = this.detectUsedHelpers(entries);

    // 헬퍼 함수 import 추가
    const imports = [...helpers];
    if (usesFormat) {
      imports.push("createFormat");
    }
    if (imports.length > 0) {
      lines.push(`import { ${imports.join(", ")} } from "sonamu/dict";`);
    }

    if (!isDefaultLocale) {
      lines.push('import { defineLocale } from "./sd.generated";');
    }

    if (imports.length > 0 || !isDefaultLocale) {
      lines.push("");
    }

    // format 사용 시 createFormat 호출 추가
    if (usesFormat) {
      lines.push(`const format = createFormat(${JSON.stringify(locale)});`);
      lines.push("");
    }

    lines.push("/**");
    lines.push(` * Project ${locale.toUpperCase()} Dictionary`);
    lines.push(" */");

    if (isDefaultLocale) {
      lines.push("export default {");
    } else {
      lines.push("export default defineLocale({");
    }

    for (const entry of sorted) {
      // 키는 외부 입력(Excel import, 사전 편집)이므로 항상 문자열 리터럴로 직렬화합니다.
      const key = JSON.stringify(entry.key);
      if (entry.isFunction) {
        // 함수인 경우: 원형 그대로 출력 (외부 입력은 isExpressionFunction 검사를 통과한 값만 함수가 됨)
        lines.push(`  ${key}: ${entry.value},`);
      } else {
        lines.push(`  ${key}: ${JSON.stringify(entry.value)},`);
      }
    }

    if (isDefaultLocale) {
      lines.push("} as const;");
    } else {
      lines.push("});");
    }
    lines.push("");

    return lines.join("\n");
  }

  /**
   * i18n 설정을 가져옵니다.
   */
  private getI18nConfig(): I18nConfig {
    return Sonamu.config.i18n;
  }

  /**
   * i18n 디렉토리 경로를 반환하고, 없으면 생성합니다.
   */
  private ensureI18nDir(): string {
    const i18nDir = path.join(Sonamu.apiRootPath, "src", "i18n");
    if (!fs.existsSync(i18nDir)) {
      fs.mkdirSync(i18nDir, { recursive: true });
    }
    return i18nDir;
  }

  /**
   * dict 파일을 저장합니다.
   */
  private async saveDictFile(
    locale: string,
    entries: DictEntry[],
    isDefaultLocale: boolean,
  ): Promise<void> {
    const i18nDir = this.ensureI18nDir();
    const dictPath = path.join(i18nDir, `${locale}.ts`);
    const content = this.generateProjectDict(locale, entries, isDefaultLocale);
    const formatted = await formatCode(content, dictPath);
    fs.writeFileSync(dictPath, formatted, "utf-8");
  }

  /**
   * i18n key를 파싱하여 entity 관련 정보 추출
   */
  parseEntityKey(key: string): EntityKeyInfo {
    // entity.{EntityId} (list, create, edit 제외)
    const entityTitleMatch = key.match(/^entity\.([A-Z][a-zA-Z0-9]*)$/);
    if (
      entityTitleMatch &&
      !key.includes(".list") &&
      !key.includes(".create") &&
      !key.includes(".edit")
    ) {
      return { type: "entityTitle", entityId: entityTitleMatch[1] };
    }

    // entity.{EntityId}.{propName}
    const propTitleMatch = key.match(/^entity\.([A-Z][a-zA-Z0-9]*)\.([a-z_][a-z0-9_]*)$/);
    if (propTitleMatch) {
      return { type: "propTitle", entityId: propTitleMatch[1], propName: propTitleMatch[2] };
    }

    // enum.{EnumId}.{value}
    const enumLabelMatch = key.match(/^enum\.([A-Z][a-zA-Z0-9]*)\.(.+)$/);
    if (enumLabelMatch) {
      return { type: "enumLabel", enumId: enumLabelMatch[1], enumValue: enumLabelMatch[2] };
    }

    return { type: "other" };
  }

  /**
   * entity key에 대해 entity.json 업데이트 수행
   * @returns 업데이트 여부
   */
  async updateEntityByKey(key: string, value: string): Promise<boolean> {
    const keyInfo = this.parseEntityKey(key);

    switch (keyInfo.type) {
      case "entityTitle": {
        try {
          const entity = EntityManager.get(keyInfo.entityId);
          if (entity.title !== value) {
            entity.title = value;
            await entity.save();
            return true;
          }
        } catch {
          // entity not found
        }
        return false;
      }

      case "propTitle": {
        try {
          const entity = EntityManager.get(keyInfo.entityId);
          const propIndex = entity.props.findIndex((p) => p.name === keyInfo.propName);
          if (propIndex !== -1 && entity.props[propIndex].title !== value) {
            entity.props[propIndex].title = value;
            await entity.save();
            return true;
          }
        } catch {
          // entity not found
        }
        return false;
      }

      case "enumLabel": {
        for (const entityId of EntityManager.getAllIds()) {
          const entity = EntityManager.get(entityId);
          if (entity.enumLabels[keyInfo.enumId]) {
            if (entity.enumLabels[keyInfo.enumId][keyInfo.enumValue] !== value) {
              entity.enumLabels[keyInfo.enumId][keyInfo.enumValue] = value;
              await entity.save();
              return true;
            }
            break;
          }
        }
        return false;
      }

      default:
        return false;
    }
  }

  /**
   * sd.generated.ts에서 entity labels 추출
   * entity.json에서 관리되는 값만 포함 (.list, .create, .edit 제외)
   */
  extractEntityLabels(): DictEntry[] {
    const sdPath = path.join(Sonamu.apiRootPath, "src", "i18n", "sd.generated.ts");
    if (!fs.existsSync(sdPath)) {
      return [];
    }

    return this.parseConstObjectDeclaration(sdPath, "entityLabels");
  }

  /**
   * sd.generated.ts에서 rc-keys 추출
   * react-components에서 관리되는 i18n 키들
   * @param locale - 로케일 (ko, en 등)
   */
  extractRCKeys(locale: string): DictEntry[] {
    const sdPath = path.join(Sonamu.apiRootPath, "src", "i18n", "sd.generated.ts");
    if (!fs.existsSync(sdPath)) {
      return [];
    }

    // locale별 변수명 매핑 (sd.template.ts의 getRCKeysVarName과 동일)
    const varName = (() => {
      if (locale === "ko") return "rcKeysKo";
      if (locale === "en") return "rcKeysEn";
      // 다른 locale은 en을 fallback으로 사용
      return "rcKeysEn";
    })();

    return this.parseConstObjectDeclaration(sdPath, varName);
  }

  /**
   * Project dict 파일([locale].ts)에서 딕셔너리 로드
   */
  loadProjectDict(locale: string) {
    const dictPath = path.join(Sonamu.apiRootPath, "src", "i18n", `${locale}.ts`);
    if (!fs.existsSync(dictPath)) {
      return { entries: [] };
    }
    return { entries: this.parseDictFile(dictPath) };
  }

  /**
   * 딕셔너리 데이터 수집 (sonamu + entity + project)
   */
  async collectDictionary(): Promise<DictionaryResult> {
    const { defaultLocale, supportedLocales } = this.getI18nConfig();
    const locales = supportedLocales;

    const rows: DictionaryRow[] = [];
    const rowMap = new Map<string, DictionaryRow>();

    // 1. RC Keys (sonamu source, 각 locale별)
    for (const locale of locales) {
      const rcKeys = this.extractRCKeys(locale);
      for (const rcKey of rcKeys) {
        let row = rowMap.get(rcKey.key);
        if (!row) {
          row = {
            key: rcKey.key,
            source: "sonamu",
            isFunction: rcKey.isFunction ?? false,
          };
          rowMap.set(rcKey.key, row);
        }
        row[locale] = rcKey.value;
        if (rcKey.isFunction) {
          row.isFunction = true;
        }
      }
    }

    // 2. Entity labels (default locale 기준)
    const entityLabels = this.extractEntityLabels();
    for (const label of entityLabels) {
      const row: DictionaryRow = {
        key: label.key,
        source: "entity",
        isFunction: label.isFunction ?? false,
        [defaultLocale]: label.value,
      };
      rowMap.set(label.key, row);
    }

    // 3. Project dict (각 locale별)
    for (const locale of locales) {
      const { entries } = this.loadProjectDict(locale);
      for (const entry of entries) {
        const existing = rowMap.get(entry.key);
        if (existing) {
          // sonamu, entity source가 있으면 해당 locale 값만 추가
          existing[locale] = entry.value;
          if (entry.isFunction) {
            existing.isFunction = true;
          }
        } else {
          // project source로 새로 추가
          let row = rowMap.get(entry.key);
          if (!row) {
            row = {
              key: entry.key,
              source: "project",
              isFunction: entry.isFunction,
            };
            rowMap.set(entry.key, row);
          }
          row[locale] = entry.value;
        }
      }
    }

    rows.push(...rowMap.values());
    rows.sort((a, b) => a.key.localeCompare(b.key));

    // 통계 계산: locale별 (채워진 값 / 전체 키 수)
    const stats: Record<string, { total: number; filled: number; percent: number }> = {};
    const total = rows.length;
    for (const locale of locales) {
      const filled = rows.filter((row) => !!row[locale]).length;
      const percent = total > 0 ? Math.round((filled / total) * 100) : 0;
      stats[locale] = { total, filled, percent };
    }

    return { rows, locales, defaultLocale, stats };
  }

  /**
   * 딕셔너리 조회
   */
  async getDictionary(): Promise<DictionaryResult> {
    return this.collectDictionary();
  }

  /**
   * Excel로 내보내기
   */
  async exportToExcel(): Promise<{ filename: string; buffer: Buffer }> {
    const { rows, locales } = await this.collectDictionary();

    const wb = new Workbook();
    const sheet = "i18n";
    wb.setSheetName("Sheet1", sheet);

    const projectName = `${Sonamu.config.projectName ?? "Sonamu"} Dictionary`;
    const headers = ["key", "source", ...locales];

    // 스타일 정의
    const titleStyleId = wb.addStyle({
      font: { size: 23 },
      alignment: { vertical: "center", horizontal: "left" },
    });
    const headerStyleId = wb.addStyle({
      font: { bold: true, size: 11 },
      alignment: { horizontal: "center", vertical: "center" },
      fill: { pattern: "solid", fgColor: "F1F1F1" },
      border: {
        top: { style: "thin", color: "D0D0D0" },
        left: { style: "thin", color: "D0D0D0" },
        bottom: { style: "thin", color: "D0D0D0" },
        right: { style: "thin", color: "D0D0D0" },
      },
    });
    const dataStyleId = wb.addStyle({
      font: { size: 11 },
      alignment: { vertical: "center", horizontal: "left" },
    });

    // 행 1: 프로젝트명
    wb.setCellValue(sheet, "A1", projectName);
    wb.setCellStyle(sheet, "A1", titleStyleId);
    wb.setRowHeight(sheet, 1, 28);

    // 행 2: 빈 행 (기본값)

    // 행 3: 헤더
    wb.setRowValues(sheet, 3, "A", headers);
    wb.setRowHeight(sheet, 3, 26);
    for (let col = 0; col < headers.length; col++) {
      wb.setCellStyle(sheet, `${colLetter(col)}3`, headerStyleId);
    }

    // 행 4 이후: 데이터
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const values = [row.key, row.source, ...locales.map((locale) => row[locale] ?? "")];
      const rowNum = i + 4;
      wb.setRowValues(sheet, rowNum, "A", values);
      wb.setRowHeight(sheet, rowNum, 24);
      for (let col = 0; col < values.length; col++) {
        wb.setCellStyle(sheet, `${colLetter(col)}${rowNum}`, dataStyleId);
      }
    }

    // 컬럼 너비 계산
    const MAX_WIDTH = 50;
    const MIN_WIDTH = 10;
    const columnWidths: number[] = headers.map((header) => Math.max(header.length, MIN_WIDTH));

    for (const row of rows) {
      const values = [row.key, row.source, ...locales.map((locale) => row[locale] ?? "")];
      values.forEach((value, idx) => {
        const textLength = String(value).length;
        columnWidths[idx] = Math.min(Math.max(columnWidths[idx], textLength), MAX_WIDTH);
      });
    }

    // 컬럼 너비 적용
    for (let col = 0; col < columnWidths.length; col++) {
      wb.setColWidth(sheet, colLetter(col), columnWidths[col] + 2);
    }

    return {
      filename: `${projectName}-${new Date().toISOString().split("T")[0]}.xlsx`,
      buffer: wb.writeBufferSync(),
    };
  }

  /**
   * UI 편집 API나 Excel import로 받은 외부 값을 사전 엔트리로 만듭니다.
   *
   * 같은 locale 사전 파일에 이미 있는 함수 엔트리(`trustedKeys` 중 하나의 키)와 원문이 같으면
   * 그 함수를 그대로 유지합니다. 내보낸 Excel을 다시 가져오거나 키 이름만 바꿀 때, 허용 목록에
   * 없는 형태의 기존 함수도 문자열로 바뀌지 않게 하기 위함입니다.
   * 그 밖의 값은 허용된 화살표 함수(`isExpressionFunction`)일 때만 함수 엔트리가 되고,
   * 나머지는 모두 문자열 엔트리로 저장합니다.
   *
   * @param key - 저장할 키
   * @param value - 외부에서 받은 값 (trim된 문자열)
   * @param existingEntries - 같은 locale의 현재 사전 파일 엔트리
   * @param trustedKeys - 기존 함수를 이어받을 수 있는 키 (기본값: `key`, 키 변경 시 이전 키 포함)
   */
  private toInputEntry(
    key: string,
    value: string,
    existingEntries: DictEntry[],
    trustedKeys: string[] = [key],
  ): DictEntry {
    const preserved = existingEntries.find(
      (e) => e.isFunction && trustedKeys.includes(e.key) && e.value === value,
    );
    if (preserved) {
      return { key, value: preserved.value, isFunction: true };
    }
    return { key, value, isFunction: this.isExpressionFunction(value) };
  }

  /**
   * Excel에서 가져오기
   *
   * 형식:
   * - 1행: 프로젝트명
   * - 2행: 빈 행
   * - 3행: 헤더 (key, source, locales...)
   * - 4행 이후: 데이터
   */
  async importFromExcel(buffer: Buffer): Promise<ImportResult> {
    const wb = Workbook.openBufferSync(buffer);
    const sheet = wb.sheetNames[0];
    const allRows = wb.getRows(sheet);

    const { defaultLocale, supportedLocales } = this.getI18nConfig();
    const locales = supportedLocales;

    let updatedEntities = 0;
    let updatedLocales = 0;

    // 함수 엔트리 유지 판단에 쓸 locale별 현재 사전 파일 엔트리
    const existingDictEntries: Record<string, DictEntry[]> = {};
    for (const locale of locales) {
      existingDictEntries[locale] = this.loadProjectDict(locale).entries;
    }

    // entity.json 갱신은 모든 행을 엔트리로 만든 뒤에 적용한다 (중간에 실패한 import가 일부만 반영되지 않게).
    const entityUpdates: { key: string; value: string }[] = [];

    // locale별 project dict entries
    const projectDictEntries: Record<string, DictEntry[]> = {};
    for (const locale of locales) {
      projectDictEntries[locale] = [];
    }

    // 헤더 행 찾기: 첫 번째 컬럼(A)이 "key"인 행
    let headerRowNum = 0;
    for (const rowData of allRows) {
      const firstCell = rowData.cells.find((c) => c.column === "A");
      const firstCellValue = readCellText(firstCell).trim().toLowerCase();
      if (firstCellValue === "key") {
        headerRowNum = rowData.row;
        break;
      }
    }

    if (headerRowNum === 0) {
      throw new BadRequestException(SD("sonamu.error.headerRowNotFound"));
    }

    // 헤더 행에서 컬럼 매핑 구성
    const headerRowData = allRows.find((r) => r.row === headerRowNum);
    const colToHeader: Map<string, string> = new Map();
    if (headerRowData) {
      for (const cell of headerRowData.cells) {
        colToHeader.set(cell.column, readCellText(cell));
      }
    }

    // 데이터 행 읽기 (헤더 다음 행부터)
    for (const rowData of allRows) {
      if (rowData.row <= headerRowNum) continue;

      const rowValues: Record<string, string> = {};
      for (const cell of rowData.cells) {
        const headerName = colToHeader.get(cell.column);
        if (headerName) {
          rowValues[headerName] = readCellText(cell);
        }
      }

      const key = rowValues.key;
      const source =
        /* SAFETY: 동기화된 사전 키와 값 계약이 이 값의 타입을 보장한다. */ rowValues.source as
          | "entity"
          | "project";

      if (!key || !source) continue;

      if (source === "entity") {
        // entity source: default locale만 entity.json에 저장
        const defaultValue = rowValues[defaultLocale];
        if (defaultValue) {
          entityUpdates.push({ key, value: defaultValue });
        }

        // non-default locale은 project dict에 저장
        for (const locale of locales) {
          if (locale === defaultLocale) continue;
          const cellValue = rowValues[locale]?.trim();
          if (cellValue) {
            projectDictEntries[locale].push(
              this.toInputEntry(key, cellValue, existingDictEntries[locale]),
            );
          }
        }
      } else if (source === "project") {
        // project source: 모든 locale을 project dict에 저장
        for (const locale of locales) {
          const cellValue = rowValues[locale]?.trim();
          if (cellValue) {
            projectDictEntries[locale].push(
              this.toInputEntry(key, cellValue, existingDictEntries[locale]),
            );
          }
        }
      }
    }

    for (const { key, value } of entityUpdates) {
      const updated = await this.updateEntityByKey(key, value);
      if (updated) {
        updatedEntities++;
      }
    }

    // Project dict 파일 생성
    for (const locale of locales) {
      const entries = projectDictEntries[locale];
      if (entries.length > 0) {
        await this.saveDictFile(locale, entries, locale === defaultLocale);
        updatedLocales++;
      }
    }

    return {
      success: true,
      updatedEntities,
      updatedLocales,
    };
  }

  /**
   * 딕셔너리 항목 수정
   */
  async updateEntry(params: {
    oldKey: string;
    newKey: string;
    source: "entity" | "project" | "sonamu";
    values: Record<string, string>;
  }): Promise<void> {
    const { oldKey, newKey, source, values } = params;

    const { defaultLocale, supportedLocales } = this.getI18nConfig();
    const locales = supportedLocales;

    // project dict 업데이트
    // - entity의 non-default locale
    // - project source의 모든 locale
    // - sonamu source의 모든 locale (override)
    // 모든 locale 엔트리를 먼저 만든 뒤 저장한다 (중간에 실패한 요청이 일부 locale만 바꾸지 않게).
    const pendingSaves: { locale: string; entries: DictEntry[] }[] = [];
    for (const locale of locales) {
      // entity source의 default locale은 entity.json에서 처리했으므로 스킵
      if (source === "entity" && locale === defaultLocale) continue;

      const cellValue = values[locale]?.trim();
      if (!cellValue) continue;

      // 기존 dict 로드
      const { entries } = this.loadProjectDict(locale);
      // 기존 함수 유지 판단용 원본 (아래에서 entries를 바꾸기 전 상태)
      const originalEntries = [...entries];

      // key 변경 시 기존 key 제거
      if (oldKey !== newKey) {
        const oldIndex = entries.findIndex((e) => e.key === oldKey);
        if (oldIndex !== -1) {
          entries.splice(oldIndex, 1);
        }
      }

      // 새 값 업데이트 또는 추가
      const existingIndex = entries.findIndex((e) => e.key === newKey);
      const newEntry = this.toInputEntry(newKey, cellValue, originalEntries, [oldKey, newKey]);

      if (existingIndex !== -1) {
        entries[existingIndex] = newEntry;
      } else {
        entries.push(newEntry);
      }

      pendingSaves.push({ locale, entries });
    }

    // entity source의 default locale 처리
    if (source === "entity" && values[defaultLocale]) {
      await this.updateEntityByKey(newKey, values[defaultLocale]);
    }

    // dict 파일 저장
    for (const { locale, entries } of pendingSaves) {
      await this.saveDictFile(locale, entries, locale === defaultLocale);
    }
  }

  /**
   * 딕셔너리 항목 추가
   */
  async createEntry(params: { key: string; values: Record<string, string> }): Promise<void> {
    const { key, values } = params;

    if (!key?.trim()) {
      throw new BadRequestException(SD("sonamu.error.keyRequired"));
    }

    const { defaultLocale, supportedLocales } = this.getI18nConfig();
    const locales = supportedLocales;

    // 중복 키 체크
    for (const locale of locales) {
      const { entries } = this.loadProjectDict(locale);
      if (entries.some((e) => e.key === key)) {
        throw new BadRequestException(SD("sonamu.error.keyAlreadyExists")(key));
      }
    }

    // 각 locale에 새 키 추가 (모든 locale 엔트리를 먼저 만든 뒤 저장)
    const pendingSaves: { locale: string; entries: DictEntry[] }[] = [];
    for (const locale of locales) {
      const cellValue = values[locale]?.trim();
      if (!cellValue) continue;

      const { entries } = this.loadProjectDict(locale);
      entries.push(this.toInputEntry(key, cellValue, []));
      pendingSaves.push({ locale, entries });
    }

    for (const { locale, entries } of pendingSaves) {
      await this.saveDictFile(locale, entries, locale === defaultLocale);
    }
  }

  /**
   * 딕셔너리 항목 삭제
   */
  async deleteEntry(key: string): Promise<void> {
    if (!key) {
      throw new BadRequestException(SD("sonamu.error.keyRequired"));
    }

    const { defaultLocale, supportedLocales } = this.getI18nConfig();
    const locales = supportedLocales;

    let deleted = false;
    for (const locale of locales) {
      const { entries } = this.loadProjectDict(locale);
      const index = entries.findIndex((e) => e.key === key);
      if (index !== -1) {
        entries.splice(index, 1);
        deleted = true;

        await this.saveDictFile(locale, entries, locale === defaultLocale);
      }
    }

    if (!deleted) {
      throw new BadRequestException(SD("sonamu.error.keyNotFound")(key));
    }
  }

  /**
   * 미사용 키 검사 (ast-grep 사용)
   */
  async checkUsage(keys: string[]): Promise<UsageResult> {
    // ast-grep 설치 확인
    let sgPath: string | null = null;
    try {
      sgPath = execSync("which sg", { encoding: "utf-8" }).trim();
    } catch {
      try {
        sgPath = execSync("which ast-grep", { encoding: "utf-8" }).trim();
      } catch {
        // ast-grep not installed
      }
    }

    if (!sgPath) {
      return {
        error:
          "ast-grep이 설치되어 있지 않습니다. brew install ast-grep 또는 npm install -g @ast-grep/cli로 설치해주세요.",
        unusedKeys: [],
      };
    }

    const searchPaths: string[] = [];
    for (const entry of ["api", "web", "app"]) {
      const srcPath = path.join(Sonamu.appRootPath, entry, "src");
      if (fs.existsSync(srcPath)) {
        searchPaths.push(srcPath);
      }
    }

    if (searchPaths.length === 0) {
      return {
        error: "검색할 src 디렉토리를 찾을 수 없습니다.",
        unusedKeys: [],
      };
    }

    const usedKeys = new Set<string>();

    try {
      // ast-grep으로 SD("...") 패턴 검색
      // 패턴: SD("KEY") 또는 SD('KEY') 형태
      const patterns = ['SD("$KEY")', "SD('$KEY')"];

      for (const searchPath of searchPaths) {
        for (const pattern of patterns) {
          try {
            const result = execSync(`${sgPath} --pattern '${pattern}' --json ${searchPath}`, {
              encoding: "utf-8",
              maxBuffer: 50 * 1024 * 1024, // 50MB
            });

            if (result.trim()) {
              const matches = JSON.parse(result);
              for (const match of matches) {
                // metaVariables.single.KEY.text에서 키 추출
                const keyText = match.metaVariables?.single?.KEY?.text;
                if (keyText) {
                  // 따옴표 제거
                  const cleanKey = keyText.replace(/^["']|["']$/g, "");
                  usedKeys.add(cleanKey);
                }
              }
            }
          } catch {
            // 패턴 매치 없으면 에러 (무시)
          }
        }
      }

      // keys 중에서 usedKeys에 없는 것들이 미사용 키
      const unusedKeys = keys.filter((k) => !usedKeys.has(k));

      return { unusedKeys, usedKeysCount: usedKeys.size };
    } catch (e) {
      return {
        error: `검색 중 오류 발생: ${e instanceof Error ? e.message : String(e)}`,
        unusedKeys: [],
      };
    }
  }
}

export const sonamuDictionary = new SonamuDictionary();
