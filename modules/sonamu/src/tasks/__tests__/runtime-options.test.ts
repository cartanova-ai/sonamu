import { describe, expect, it } from "vitest";

import {
  createWorkflowScheduleKey,
  hasWorkflowQueue,
  parseBooleanEnv,
  resolveWorkflowRuntimeOptions,
} from "../runtime-options";

describe("resolveWorkflowRuntimeOptions", () => {
  it("tasks 설정이 없으면 worker와 scheduler를 모두 끈다", () => {
    const resolved = resolveWorkflowRuntimeOptions(undefined, {
      env: {},
      defaultEnabled: true,
      cpuCount: 8,
    });
    expect(resolved.worker).toEqual({ enabled: false, queues: [] });
    expect(resolved.scheduler.enabled).toBe(false);
    expect(resolved.queues).toEqual({ default: { concurrency: 7 } });
  });

  it("큐 설정이 없는 기존 프로젝트는 default 큐에 workerOptions.concurrency를 그대로 쓴다", () => {
    const resolved = resolveWorkflowRuntimeOptions(
      { enableWorker: true, workerOptions: { concurrency: 3, usePubSub: false, listenDelay: 10 } },
      { env: {}, defaultEnabled: false, cpuCount: 8 },
    );
    expect(resolved.queues).toEqual({ default: { concurrency: 3 } });
    expect(resolved.worker).toEqual({ enabled: true, queues: ["default"] });
    expect(resolved.scheduler).toEqual({ enabled: true, deduplicate: true });
    expect(resolved.workerOptions).toEqual({ usePubSub: false, listenDelay: 10 });
  });

  it("CPU가 1개여도 기본 동시성은 1 이상이다", () => {
    const resolved = resolveWorkflowRuntimeOptions(
      {},
      { env: {}, defaultEnabled: true, cpuCount: 1 },
    );
    expect(resolved.queues.default.concurrency).toBe(1);
  });

  it("worker 역할은 env > worker.enabled > enableWorker > 기본값 순서로 정한다", () => {
    const base = { enableWorker: false };
    expect(
      resolveWorkflowRuntimeOptions(base, { env: {}, defaultEnabled: true }).worker.enabled,
    ).toBe(false);
    expect(
      resolveWorkflowRuntimeOptions(
        { ...base, worker: { enabled: true } },
        { env: {}, defaultEnabled: false },
      ).worker.enabled,
    ).toBe(true);
    expect(
      resolveWorkflowRuntimeOptions(
        { ...base, worker: { enabled: true } },
        { env: { SONAMU_WORKER_ENABLED: "off" }, defaultEnabled: true },
      ).worker.enabled,
    ).toBe(false);
    expect(
      resolveWorkflowRuntimeOptions({}, { env: {}, defaultEnabled: true }).worker.enabled,
    ).toBe(true);
  });

  it("scheduler는 명시하지 않으면 확정된 worker 역할을 따르고, 명시하면 독립적으로 켠다", () => {
    const followsEnv = resolveWorkflowRuntimeOptions(
      { enableWorker: true },
      { env: { SONAMU_WORKER_ENABLED: "false" }, defaultEnabled: true },
    );
    expect(followsEnv.scheduler.enabled).toBe(false);

    const schedulerOnly = resolveWorkflowRuntimeOptions(
      { worker: { enabled: false }, scheduler: { enabled: true } },
      { env: {}, defaultEnabled: false },
    );
    expect(schedulerOnly.worker).toEqual({ enabled: false, queues: [] });
    expect(schedulerOnly.scheduler.enabled).toBe(true);

    const envScheduler = resolveWorkflowRuntimeOptions(
      { scheduler: { enabled: true, deduplicate: false } },
      { env: { SONAMU_SCHEDULER_ENABLED: "0" }, defaultEnabled: true },
    );
    expect(envScheduler.scheduler).toEqual({ enabled: false, deduplicate: false });
  });

  it("worker.queues를 생략하면 정의된 모든 큐를 소비하고, env 목록이 설정보다 우선한다", () => {
    const tasks = {
      queues: { ai: { concurrency: 2 }, notification: { concurrency: 5 } },
      worker: { enabled: true, queues: ["ai"] },
    };
    const all = resolveWorkflowRuntimeOptions(
      { ...tasks, worker: { enabled: true } },
      { env: {}, defaultEnabled: false, cpuCount: 4 },
    );
    expect(all.worker.queues).toEqual(["ai", "notification", "default"]);
    expect(all.queues.default.concurrency).toBe(3);

    const fromEnv = resolveWorkflowRuntimeOptions(tasks, {
      env: { SONAMU_WORKER_QUEUES: " default , notification,default" },
      defaultEnabled: false,
    });
    expect(fromEnv.worker.queues).toEqual(["default", "notification"]);
  });

  it("정의되지 않은 worker 큐는 상속 속성 이름이어도 거부한다", () => {
    for (const queue of ["unknown", "toString", "__proto__", "constructor"]) {
      expect(() =>
        resolveWorkflowRuntimeOptions(
          { worker: { enabled: true } },
          { env: { SONAMU_WORKER_QUEUES: queue }, defaultEnabled: false },
        ),
      ).toThrow(/undefined queue/);
    }
    expect(() =>
      resolveWorkflowRuntimeOptions(
        { worker: { enabled: true, queues: [] } },
        { env: {}, defaultEnabled: false },
      ),
    ).toThrow(/at least one queue/);
  });

  it("worker가 꺼져 있으면 worker 큐 목록을 검증하지 않고 무시한다", () => {
    const resolved = resolveWorkflowRuntimeOptions(
      { worker: { enabled: false, queues: ["unknown"] } },
      { env: { SONAMU_WORKER_QUEUES: "unknown" }, defaultEnabled: true },
    );
    expect(resolved.worker).toEqual({ enabled: false, queues: [] });

    // 형식이 잘못된 큐 목록 env도 worker가 꺼져 있으면 읽지 않습니다.
    const malformed = resolveWorkflowRuntimeOptions(
      { worker: { enabled: false } },
      { env: { SONAMU_WORKER_QUEUES: "default,,ai" }, defaultEnabled: true },
    );
    expect(malformed.worker).toEqual({ enabled: false, queues: [] });
  });

  it("잘못된 동시성, 큐 이름, namespace, env 값은 초기화 시 예외를 던진다", () => {
    const ctx = { env: {}, defaultEnabled: false };
    expect(() =>
      resolveWorkflowRuntimeOptions({ queues: { ai: { concurrency: 0 } } }, ctx),
    ).toThrow(/tasks.queues.ai.concurrency/);
    expect(() =>
      resolveWorkflowRuntimeOptions({ workerOptions: { concurrency: 1.5 } }, ctx),
    ).toThrow(/workerOptions.concurrency/);
    expect(() =>
      resolveWorkflowRuntimeOptions({ queues: { " ai": { concurrency: 1 } } }, ctx),
    ).toThrow(/queue name/);
    expect(() => resolveWorkflowRuntimeOptions({ namespaceId: " " }, ctx)).toThrow(/namespaceId/);
    expect(() =>
      resolveWorkflowRuntimeOptions(
        {},
        { env: { SONAMU_SCHEDULER_ENABLED: "enabled" }, defaultEnabled: false },
      ),
    ).toThrow(/SONAMU_SCHEDULER_ENABLED/);
    expect(() =>
      resolveWorkflowRuntimeOptions(
        { enableWorker: true },
        { env: { SONAMU_WORKER_QUEUES: "default,,ai" }, defaultEnabled: false },
      ),
    ).toThrow(/empty queue name/);
  });
});

describe("tasks.namespaceId 검증", () => {
  const ctx = { env: {}, defaultEnabled: false };

  it("빈 문자열이나 앞뒤 공백이 있는 namespace는 잘라 쓰지 않고 거부한다", () => {
    for (const namespaceId of ["", " ", " tenant", "tenant ", "\ttenant", "tenant\n"]) {
      expect(() => resolveWorkflowRuntimeOptions({ namespaceId }, ctx)).toThrow(
        /tasks.namespaceId must be a non-empty string without surrounding whitespace/,
      );
    }
  });

  it("앞뒤 공백이 없는 namespace와 생략한 namespace는 그대로 쓴다", () => {
    expect(resolveWorkflowRuntimeOptions({ namespaceId: "tenant a" }, ctx).namespaceId).toBe(
      "tenant a",
    );
    expect(resolveWorkflowRuntimeOptions({}, ctx).namespaceId).toBeUndefined();
    expect(resolveWorkflowRuntimeOptions(undefined, ctx).namespaceId).toBeUndefined();
  });
});

describe("parseBooleanEnv", () => {
  it("빈 값은 미지정으로 보고, 대소문자와 공백을 무시한다", () => {
    expect(parseBooleanEnv("X", undefined)).toBeUndefined();
    expect(parseBooleanEnv("X", " ")).toBeUndefined();
    expect(parseBooleanEnv("X", " TRUE ")).toBe(true);
    expect(parseBooleanEnv("X", "No")).toBe(false);
  });
});

describe("hasWorkflowQueue", () => {
  it("상속 속성은 큐로 보지 않는다", () => {
    const { queues } = resolveWorkflowRuntimeOptions(undefined, { env: {}, defaultEnabled: false });
    expect(hasWorkflowQueue(queues, "default")).toBe(true);
    expect(hasWorkflowQueue(queues, "toString")).toBe(false);
    expect(hasWorkflowQueue(queues, "__proto__")).toBe(false);
  });
});

describe("createWorkflowScheduleKey", () => {
  it("워크플로우 이름, 스케줄 이름, 예정 시각만으로 안정적인 키를 만든다", () => {
    const at = new Date("2026-01-02T03:04:00.000Z");
    expect(createWorkflowScheduleKey("remind", "remind-hourly", at)).toBe(
      '["remind","remind-hourly","2026-01-02T03:04:00.000Z"]',
    );
    expect(createWorkflowScheduleKey("remind", "remind-hourly", new Date(at))).toBe(
      createWorkflowScheduleKey("remind", "remind-hourly", at),
    );
  });
});
