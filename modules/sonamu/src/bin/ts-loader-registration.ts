import { createRequire } from "node:module";
import { register } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const tsLoaderRegisterStateKey = Symbol.for("sonamu.ts-loader-register.state");
const require = createRequire(import.meta.url);

type TsLoaderRegisterState = {
  registered: boolean;
};

type GlobalWithTsLoaderRegisterState = typeof globalThis & {
  [tsLoaderRegisterStateKey]?: TsLoaderRegisterState;
};

export interface TsLoaderRegistrationDependencies {
  hasTypeScriptLoader: (apiRoot: string) => boolean;
  registerLoader: (specifier: string, options: { parentURL: string }) => void;
  resolveLoaderPath: () => string;
}

const tsLoaderRegistrationDependencies: TsLoaderRegistrationDependencies = {
  hasTypeScriptLoader(apiRoot) {
    const configUrl = pathToFileURL(path.join(apiRoot, "src/sonamu.config")).href;
    try {
      // 확장자 없는 경로에 .ts를 붙여 주면 이미 TypeScript 로더가 동작하는 프로세스입니다.
      return import.meta.resolve(configUrl).endsWith(".ts");
    } catch {
      return false;
    }
  },
  registerLoader(specifier, options) {
    register(specifier, options);
  },
  resolveLoaderPath() {
    return require.resolve("@sonamu-kit/ts-loader/loader");
  },
};

function getTsLoaderRegisterState(): TsLoaderRegisterState {
  const globalState =
    /* SAFETY: CLI 파서와 빌드 도구 입력 계약이 이 값의 타입을 보장한다. */ globalThis as GlobalWithTsLoaderRegisterState;

  if (!globalState[tsLoaderRegisterStateKey]) {
    globalState[tsLoaderRegisterStateKey] = { registered: false };
  }

  return globalState[tsLoaderRegisterStateKey];
}

/**
 * TypeScript 소스를 읽을 수 있도록 ts-loader를 한 번만 등록합니다.
 *
 * `tsx src/script.ts`처럼 이미 TypeScript 로더가 있는 프로세스에는 등록하지 않습니다.
 * 두 로더는 `.ts`가 붙은 import를 서로 다르게 다뤄, 함께 켜면 설정 파일을 읽다가 실패합니다.
 */
export async function ensureTsLoaderRegistered(
  apiRoot: string,
  dependencies: TsLoaderRegistrationDependencies = tsLoaderRegistrationDependencies,
): Promise<void> {
  const state = getTsLoaderRegisterState();
  if (state.registered || dependencies.hasTypeScriptLoader(apiRoot)) {
    return;
  }

  const loaderPath = dependencies.resolveLoaderPath();

  dependencies.registerLoader(pathToFileURL(loaderPath).href, {
    parentURL: import.meta.url,
  });
  state.registered = true;
}
