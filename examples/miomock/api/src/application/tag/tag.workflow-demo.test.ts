import { BadRequestException, Sonamu } from "sonamu";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { TagModel } from "./tag.model";

// DB 없이 등록 직전 검증만 확인하므로 WorkflowManager.run을 가짜 핸들로 대체한다.
const runMock = vi.fn(async (target: { name: string; version: string | null }) => ({
  workflowRun: {
    id: crypto.randomUUID(),
    workflowName: target.name,
    version: target.version,
    queue: "default",
  },
}));

beforeEach(() => {
  runMock.mockClear();
  // 테스트 대상은 run만 호출하므로 나머지 멤버가 없는 가짜 매니저로 충분하다.
  vi.spyOn(Sonamu, "workflows", "get").mockReturnValue(
    Object.assign(Object.create(null), { run: runMock }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TagModel 워크플로 데모 입력 범위", () => {
  describe("runQueueDemo", () => {
    test("기본값이면 ai 3건, notification 3건, find-all-users 1건을 등록한다", async () => {
      const { runs } = await TagModel.runQueueDemo();

      expect(runs).toHaveLength(7);
      expect(runMock).toHaveBeenCalledTimes(7);
      expect(runMock).toHaveBeenCalledWith(
        { name: "ai-slow-workflow", version: "v1" },
        { label: "ai-1", delayMs: 3_000 },
      );
    });

    test("경계값(0, 20, 100, 60000)은 허용한다", async () => {
      await TagModel.runQueueDemo(0, 20, 100);
      expect(runMock).toHaveBeenCalledTimes(21);

      runMock.mockClear();
      await TagModel.runQueueDemo(20, 0, 60_000);
      expect(runMock).toHaveBeenCalledTimes(21);
    });

    test.each([
      ["aiCount 음수", -1, 3, 3_000],
      ["aiCount 상한 초과", 21, 3, 3_000],
      ["aiCount 소수", 1.5, 3, 3_000],
      ["notificationCount 음수", 3, -1, 3_000],
      ["notificationCount 상한 초과", 3, 21, 3_000],
      ["aiDelayMs 하한 미만", 3, 3, 99],
      ["aiDelayMs 상한 초과", 3, 3, 60_001],
      ["aiDelayMs 소수", 3, 3, 100.5],
      ["aiCount NaN", Number.NaN, 3, 3_000],
    ])(
      "%s이면 400 오류를 던지고 아무것도 등록하지 않는다",
      async (_, aiCount, notificationCount, aiDelayMs) => {
        await expect(
          TagModel.runQueueDemo(aiCount, notificationCount, aiDelayMs),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(runMock).not.toHaveBeenCalled();
      },
    );
  });

  describe("runSingleWorkflow", () => {
    test("delayMs 범위 안이면 ai-slow-workflow 입력으로 전달한다", async () => {
      await TagModel.runSingleWorkflow("ai-slow-workflow", "v1", undefined, "single-ai", 4_000);

      expect(runMock).toHaveBeenCalledWith(
        { name: "ai-slow-workflow", version: "v1", queue: undefined },
        { label: "single-ai", delayMs: 4_000 },
      );
    });

    test("delayMs를 생략한 미등록 버전(v99)도 그대로 등록한다", async () => {
      await TagModel.runSingleWorkflow("ai-slow-workflow", "v99", "ai", "unregistered-v99");

      expect(runMock).toHaveBeenCalledWith(
        { name: "ai-slow-workflow", version: "v99", queue: "ai" },
        { label: "unregistered-v99", delayMs: undefined },
      );
    });

    test.each([99, 60_001, 1_000.5])(
      "delayMs %s이면 400 오류를 던지고 등록하지 않는다",
      async (delayMs) => {
        await expect(
          TagModel.runSingleWorkflow("ai-slow-workflow", "v1", undefined, "single-ai", delayMs),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(runMock).not.toHaveBeenCalled();
      },
    );
  });
});
