import { cache, Sonamu } from "sonamu";
import { bootstrap } from "sonamu/test";
import { beforeAll, describe, expect, test, vi } from "vitest";

bootstrap(vi);

// SON-807: bootstrap이 테스트 사이에 @cache를 비워야 한다.
// 아래 두 테스트는 순서대로 실행되며 같은 @cache 메서드를 공유한다.
describe("bootstrap - 테스트 간 캐시 격리", () => {
  // isolate: false 병렬 모드에서는 워커의 Sonamu 싱글톤을 파일 간 공유하므로 캐시 매니저를 새로 만든다.
  beforeAll(async () => {
    Sonamu.isInitialized = false;
    await Sonamu.initForTesting();
  });

  const target = { constructor: { name: "IsolationClass" }, frameName: "Isolation" };
  // restoreMocks가 vi.fn 호출 기록을 테스트마다 초기화하므로 테스트 사이에 유지되는 카운터를 사용한다.
  let originalCalls = 0;
  const descriptor = {
    value: (): Promise<string> => {
      originalCalls += 1;
      return Promise.resolve("value");
    },
  };
  cache({ ttl: "1m" })(target, "load", descriptor);
  const cachedLoad = (): Promise<string> => descriptor.value.call(target);

  test("A: 첫 호출은 원본을 실행하고 결과를 캐시", async () => {
    await cachedLoad();
    await cachedLoad();

    expect(originalCalls).toBe(1);
  });

  test("B: 이전 테스트에서 캐시된 값이 보이지 않아 원본을 다시 실행", async () => {
    await cachedLoad();

    expect(originalCalls).toBe(2);
  });
});
