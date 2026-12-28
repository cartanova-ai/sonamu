import { afterEach, describe, expect, it, vi } from "vitest";

import { markHmrHookInitialized } from "../../bin/hmr-hook-registration";
import { isHotReloadServer } from "../controller";

describe("isHotReloadServer", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, Symbol.for("sonamu.hmr-hook.initialized"));
    vi.unstubAllEnvs();
  });

  it("HMR 훅이 초기화되지 않은 프로세스는 hot reload 서버가 아니다", () => {
    expect(isHotReloadServer()).toBe(false);
  });

  it("HMR 훅이 초기화된 프로세스는 hot reload 서버다", () => {
    markHmrHookInitialized();

    expect(isHotReloadServer()).toBe(true);
  });

  it("HOT 환경 변수만으로는 hot reload 서버가 되지 않는다", () => {
    vi.stubEnv("HOT", "yes");

    expect(isHotReloadServer()).toBe(false);
  });
});
