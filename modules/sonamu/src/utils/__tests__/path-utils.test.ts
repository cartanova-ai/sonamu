import { afterEach, describe, expect, it } from "vitest";

import { startProcessFromBuiltProject } from "../../__tests__/helpers/process-entry";
import { runtimePath } from "../path-utils";

describe("runtimePath의 기본 실행 환경 판단", () => {
  let restoreProcessEntry: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await restoreProcessEntry?.();
    restoreProcessEntry = undefined;
  });

  it("소스 실행이면 src 경로를 돌려준다", () => {
    expect(runtimePath("dist/application/user/user.model.js")).toBe(
      "src/application/user/user.model.ts",
    );
  });

  it("프로젝트의 dist에서 시작한 프로세스에는 dist 경로를 돌려준다", async () => {
    restoreProcessEntry = await startProcessFromBuiltProject();

    expect(runtimePath("src/application/user/user.model.ts")).toBe(
      "dist/application/user/user.model.js",
    );
  });
});
