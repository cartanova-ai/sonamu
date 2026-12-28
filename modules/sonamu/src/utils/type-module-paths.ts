import path from "path";

import { globAsync } from "./async-utils";
import { runtimePath } from "./path-utils";

/**
 * Zod 타입을 내보내는 `*.types.ts`와 `*.generated.ts`의 경로를 찾습니다.
 *
 * AOT validator registry(`sonamu.validators.generated.ts`)는 제외합니다. 여기서 찾은 파일은 sync가
 * 생성 파일을 갱신하기 전에 import됩니다. registry가 이름이 바뀐 타입을 아직 옛 이름으로 import하고 있으면
 * 갱신 단계에 가지 못하고 프로세스가 죽습니다.
 */
export async function findTypeModulePaths(apiRootPath: string): Promise<string[]> {
  const patterns = ["src/application/**/*.types.ts", "src/application/**/*.generated.ts"];
  const typeModulePaths = await Promise.all(
    patterns.map((pattern) => globAsync(path.join(apiRootPath, runtimePath(pattern)))),
  );

  return typeModulePaths
    .flat()
    .filter((filePath) => !path.basename(filePath).startsWith("sonamu.validators.generated."));
}
