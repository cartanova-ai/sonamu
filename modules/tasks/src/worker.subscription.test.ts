import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { type Backend, type ClaimWorkflowRunParams, type FailWorkflowRunParams } from "./backend";
import { OpenWorkflow } from "./client";
import { ok } from "./core/result";
import { type WorkflowRun } from "./core/workflow";
import { type OnSubscribed } from "./database/pubsub";
import { type Worker } from "./worker";

// DB 없이 워커의 구독 수명 주기(해제, 재시도, 세대 분리)와 미등록 버전 기록을 검증합니다.

type SubscribeResult = void | (() => void);

interface FakeBackendOptions {
  /** subscribe 호출마다 실행됩니다. 지정하지 않으면 해제 함수를 반환하는 구독을 등록합니다. */
  subscribe?: (callback: OnSubscribed, register: () => () => void) => Promise<SubscribeResult>;
  claim?: (params: Readonly<ClaimWorkflowRunParams>) => Promise<WorkflowRun | null>;
}

function createFakeBackend(options: FakeBackendOptions = {}) {
  // 현재 등록된 콜백. 해제 함수가 호출되면 빠집니다.
  const listeners = new Set<OnSubscribed>();
  // subscribe에 전달된 모든 콜백(해제 여부와 무관)
  const subscribedCallbacks: OnSubscribed[] = [];
  const disposeCalls: OnSubscribed[] = [];
  const claimCalls: ClaimWorkflowRunParams[] = [];
  const failCalls: FailWorkflowRunParams[] = [];

  const unexpected = (name: string) => async () => {
    throw new Error(`Unexpected ${name} call`);
  };

  const backend = {
    subscribe(callback: OnSubscribed): Promise<SubscribeResult> {
      subscribedCallbacks.push(callback);
      const register = () => {
        listeners.add(callback);
        return () => {
          disposeCalls.push(callback);
          listeners.delete(callback);
        };
      };
      if (options.subscribe) return options.subscribe(callback, register);
      return Promise.resolve(register());
    },
    async publish() {},
    createWorkflowRun: unexpected("createWorkflowRun"),
    async getWorkflowRun() {
      return null;
    },
    listWorkflowRuns: unexpected("listWorkflowRuns"),
    async claimWorkflowRun(params) {
      claimCalls.push({ ...params });
      return options.claim ? options.claim(params) : null;
    },
    async extendWorkflowRunLease(params) {
      return makeRun({ id: params.workflowRunId, workerId: params.workerId });
    },
    sleepWorkflowRun: unexpected("sleepWorkflowRun"),
    async completeWorkflowRun(params) {
      return makeRun({ id: params.workflowRunId, status: "completed" });
    },
    async failWorkflowRun(params) {
      failCalls.push({ ...params });
      return makeRun({ id: params.workflowRunId });
    },
    cancelWorkflowRun: unexpected("cancelWorkflowRun"),
    pauseWorkflowRun: unexpected("pauseWorkflowRun"),
    resumeWorkflowRun: unexpected("resumeWorkflowRun"),
    createStepAttempt: unexpected("createStepAttempt"),
    getStepAttempt: unexpected("getStepAttempt"),
    async listStepAttempts() {
      return { data: [], pagination: { next: null, prev: null } };
    },
    completeStepAttempt: unexpected("completeStepAttempt"),
    failStepAttempt: unexpected("failStepAttempt"),
  } satisfies Backend;

  /** 현재 등록된 모든 콜백에 알림을 보냅니다. */
  const notify = () =>
    Promise.allSettled([...listeners].map((listener) => Promise.resolve(listener(ok(null)))));

  return { backend, listeners, subscribedCallbacks, disposeCalls, claimCalls, failCalls, notify };
}

let runSequence = 0;

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  const now = new Date();
  runSequence++;
  return {
    namespaceId: "test",
    id: `run-${runSequence}`,
    workflowName: "workflow",
    version: null,
    queue: "default",
    status: "running",
    idempotencyKey: null,
    config: {},
    context: null,
    input: null,
    output: null,
    error: null,
    attempts: 1,
    parentStepAttemptNamespaceId: null,
    parentStepAttemptId: null,
    workerId: null,
    availableAt: now,
    deadlineAt: null,
    startedAt: now,
    finishedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 가짜 타이머를 진행시키며 stop()이 끝날 때까지 기다립니다. */
async function stopWorker(worker: Worker): Promise<void> {
  let stopped = false;
  const stopping = worker.stop().then(() => {
    stopped = true;
  });
  for (let i = 0; i < 50 && !stopped; i++) {
    await vi.advanceTimersByTimeAsync(100);
  }
  await stopping;
}

describe("Worker 구독 수명 주기", () => {
  const unhandled: unknown[] = [];
  const onUnhandled: NodeJS.UnhandledRejectionListener = (reason) => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.useRealTimers();
    // 늦게 보고되는 unhandled rejection까지 잡도록 한 번 더 이벤트 루프를 돌립니다.
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", onUnhandled);
    vi.restoreAllMocks();
    expect(unhandled).toEqual([]);
  });

  test("start와 stop을 반복해도 콜백이 하나만 남고 알림 한 번에 claim은 한 번이다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ usePubSub: true, listenDelay: 10 });

    for (let i = 0; i < 3; i++) {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.listeners.size).toBe(1);
      await stopWorker(worker);
      expect(fake.listeners.size).toBe(0);
    }

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.listeners.size).toBe(1);
    expect(fake.disposeCalls).toHaveLength(3);

    // 폴링 간격(100ms)보다 짧은 시간 안에서 알림으로 생긴 claim만 셉니다.
    const before = fake.claimCalls.length;
    const notified = fake.notify();
    await vi.advanceTimersByTimeAsync(10);
    await notified;
    expect(fake.claimCalls.length - before).toBe(1);

    await stopWorker(worker);
    expect(fake.listeners.size).toBe(0);
  });

  test("해제 함수가 없는 기존 백엔드는 재시작해도 콜백을 중복 등록하지 않고 유지된 콜백으로 깨어난다", async () => {
    const fake = createFakeBackend({
      subscribe: async (_callback, register) => {
        register();
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ usePubSub: true, listenDelay: 10 });

    for (let i = 0; i < 3; i++) {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      await stopWorker(worker);
    }
    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.subscribedCallbacks).toHaveLength(1);
    expect(fake.listeners.size).toBe(1);

    const before = fake.claimCalls.length;
    const notified = fake.notify();
    await vi.advanceTimersByTimeAsync(10);
    await notified;
    expect(fake.claimCalls.length - before).toBe(1);

    await stopWorker(worker);

    // 정지 중에는 유지된 콜백이 알림을 받아도 claim하지 않습니다.
    const stoppedBefore = fake.claimCalls.length;
    await fake.notify();
    await vi.advanceTimersByTimeAsync(500);
    expect(fake.claimCalls.length).toBe(stoppedBefore);
  });

  test("구독이 실패하면 폴링을 멈추지 않고 일정 시간 뒤 한 번만 다시 시도한다", async () => {
    let attempt = 0;
    const fake = createFakeBackend({
      subscribe: async (_callback, register) => {
        attempt++;
        if (attempt === 1) throw new Error("LISTEN 실패");
        return register();
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ usePubSub: true, listenDelay: 10 });

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.subscribedCallbacks).toHaveLength(1);
    expect(fake.listeners.size).toBe(0);

    // 재시도 대기 중에도 폴링은 계속됩니다.
    const claimsBefore = fake.claimCalls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(fake.claimCalls.length).toBeGreaterThan(claimsBefore);
    expect(fake.subscribedCallbacks).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(600);
    expect(fake.subscribedCallbacks).toHaveLength(2);
    expect(fake.listeners.size).toBe(1);

    // 성공한 뒤에는 더 이상 요청하지 않습니다.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.subscribedCallbacks).toHaveLength(2);

    await stopWorker(worker);
    expect(fake.listeners.size).toBe(0);
  });

  test("구독이 동기적으로 throw해도 unhandled rejection 없이 재시도한다", async () => {
    let attempt = 0;
    const fake = createFakeBackend({
      subscribe: (_callback, register) => {
        attempt++;
        if (attempt === 1) throw new Error("동기 실패");
        return Promise.resolve(register());
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ usePubSub: true });

    await worker.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.subscribedCallbacks).toHaveLength(2);
    expect(fake.listeners.size).toBe(1);

    await stopWorker(worker);
  });

  test("구독 요청 중 stop 후 start해도 중복 요청하지 않고 늦게 도착한 구독을 새 세대가 이어받는다", async () => {
    const pending = deferred<() => void>();
    let calls = 0;
    const fake = createFakeBackend({
      subscribe: async (_callback, register) => {
        calls++;
        if (calls === 1) {
          await pending.promise;
        }
        return register();
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ usePubSub: true });

    await worker.start();
    await stopWorker(worker);
    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.subscribedCallbacks).toHaveLength(1);

    pending.resolve(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.subscribedCallbacks).toHaveLength(1);
    expect(fake.listeners.size).toBe(1);

    await stopWorker(worker);
    expect(fake.listeners.size).toBe(0);
  });

  test("구독 요청 중 stop되면 늦게 성공한 구독은 바로 해제하고 늦게 실패해도 재시도하지 않는다", async () => {
    const gates = [deferred(), deferred()];
    let calls = 0;
    const fake = createFakeBackend({
      subscribe: async (_callback, register) => {
        const gate = gates[calls++];
        if (!gate) throw new Error("예상하지 못한 구독 요청");
        await gate.promise;
        return register();
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });

    // 늦게 성공하는 경우
    const first = client.newWorker({ usePubSub: true });
    await first.start();
    await stopWorker(first);
    gates[0]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.disposeCalls).toHaveLength(1);
    expect(fake.listeners.size).toBe(0);

    // 늦게 실패하는 경우
    const second = client.newWorker({ usePubSub: true });
    await second.start();
    await stopWorker(second);
    gates[1]?.reject(new Error("연결 종료"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.subscribedCallbacks).toHaveLength(2);
    expect(fake.listeners.size).toBe(0);
  });

  test("stop은 재시도 예약을 취소하고 다음 start에서 바로 다시 요청한다", async () => {
    let attempt = 0;
    const fake = createFakeBackend({
      subscribe: async (_callback, register) => {
        attempt++;
        if (attempt === 1) throw new Error("LISTEN 실패");
        return register();
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ usePubSub: true });

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    await stopWorker(worker);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.subscribedCallbacks).toHaveLength(1);

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.subscribedCallbacks).toHaveLength(2);
    expect(fake.listeners.size).toBe(1);
    await stopWorker(worker);
  });

  test("해제된 이전 세대 콜백이 늦게 호출되거나 지연 중이던 알림이 있어도 새 세대에서 claim하지 않는다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ usePubSub: true, listenDelay: 50 });

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    const oldCallback = fake.subscribedCallbacks[0];
    if (!oldCallback) throw new Error("구독 콜백이 없음");

    // 지연 중인 알림을 남긴 채 종료합니다.
    const delayed = Promise.resolve(oldCallback(ok(null)));
    await stopWorker(worker);
    await delayed;

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.listeners.size).toBe(1);

    // 해제 직전에 디스패치가 캡처한 이전 콜백이 늦게 호출되는 상황입니다.
    const before = fake.claimCalls.length;
    const late = Promise.resolve(oldCallback(ok(null)));
    await vi.advanceTimersByTimeAsync(50);
    await late;
    expect(fake.claimCalls.length).toBe(before);

    await stopWorker(worker);
  });

  test("종료 중에 호출한 start는 이전 실행이 모두 끝난 뒤 새로 구독하고 폴링한다", async () => {
    const firstRun = deferred();
    let claimCount = 0;
    const fake = createFakeBackend({
      claim: async (params) => {
        claimCount++;
        if (claimCount === 1) return makeRun({ workflowName: "first", workerId: params.workerId });
        return null;
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    client.defineWorkflow({ name: "first" }, async () => {
      await firstRun.promise;
      return null;
    });
    const worker = client.newWorker({ usePubSub: true });

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(claimCount).toBe(1);

    const oldStop = worker.stop();
    let started = false;
    const starting = worker.start().then(() => {
      started = true;
    });

    // 이전 실행이 끝나기 전에는 새 폴링도 새 구독도 시작하지 않습니다.
    await vi.advanceTimersByTimeAsync(300);
    expect(started).toBe(false);
    expect(claimCount).toBe(1);
    expect(fake.listeners.size).toBe(0);
    expect(fake.subscribedCallbacks).toHaveLength(1);

    firstRun.resolve();
    for (let i = 0; i < 10 && !started; i++) {
      await vi.advanceTimersByTimeAsync(100);
    }
    await oldStop;
    await starting;
    expect(fake.subscribedCallbacks).toHaveLength(2);
    expect(fake.listeners.size).toBe(1);
    const claimsAfterRestart = claimCount;
    await vi.advanceTimersByTimeAsync(300);
    expect(claimCount).toBeGreaterThan(claimsAfterRestart);

    await stopWorker(worker);
    expect(fake.listeners.size).toBe(0);
  });

  test("종료를 기다리던 start 뒤에 stop을 다시 호출하면 정지 상태로 끝난다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ usePubSub: true });

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    const firstStop = worker.stop();
    const starting = worker.start();
    await stopWorker(worker);
    await Promise.all([firstStop, starting]);

    const claims = fake.claimCalls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.claimCalls.length).toBe(claims);
    expect(fake.listeners.size).toBe(0);
    expect(fake.subscribedCallbacks).toHaveLength(1);
  });
});

describe("Worker 미등록 워크플로 기록", () => {
  test("빈 문자열 버전은 버전 없음과 구분해 실패 메시지에 남긴다", async () => {
    const runs = [
      makeRun({ workflowName: "unknown", version: "" }),
      makeRun({ workflowName: "unknown", version: null }),
    ];
    const fake = createFakeBackend({
      claim: async (params) => {
        const run = runs.shift();
        return run ? { ...run, workerId: params.workerId } : null;
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker();

    await worker.tick();
    await worker.tick();
    await worker.stop();

    expect(fake.failCalls.map((call) => call.error.message)).toEqual([
      'Workflow "unknown" (version: "") is not registered',
      'Workflow "unknown" is not registered',
    ]);
  });
});
