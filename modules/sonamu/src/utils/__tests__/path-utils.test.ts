import { afterEach, describe, expect, it, vi } from "vitest";

import { runtimePath } from "../path-utils";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runtimePath의 기본 실행 환경 판단", () => {
  it.each([{ HOT: "yes" }, { VITEST: "true" }])(
    "소스 실행(%j)이면 src 경로를 돌려준다",
    (sourceRuntimeEnv) => {
      vi.stubEnv("HOT", undefined);
      vi.stubEnv("VITEST", undefined);
      for (const [name, value] of Object.entries(sourceRuntimeEnv)) {
        vi.stubEnv(name, value);
      }

      expect(runtimePath("dist/application/user/user.model.js")).toBe(
        "src/application/user/user.model.ts",
      );
    },
  );

  it("소스 실행이 아니면 NODE_ENV가 test여도 설정 로드와 같이 dist 경로를 돌려준다", () => {
    vi.stubEnv("HOT", undefined);
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("NODE_ENV", "test");

    expect(runtimePath("src/application/user/user.model.ts")).toBe(
      "dist/application/user/user.model.js",
    );
  });
});
