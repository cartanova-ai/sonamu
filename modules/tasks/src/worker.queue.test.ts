import { describe, expect, test } from "vitest";

import { type Backend, type ClaimWorkflowRunParams, type CreateWorkflowRunParams } from "./backend";
import { declareWorkflow, OpenWorkflow } from "./client";
import { ok } from "./core/result";
import { type WorkflowRun } from "./core/workflow";
import { type OnSubscribed } from "./database/pubsub";

// DB 없이 워커의 슬롯 예약, 큐 전달, 레지스트리 복사본 사용을 검증합니다.

interface FakeBackendOptions {
  claim?: (params: Readonly<ClaimWorkflowRunParams>) => Promise<WorkflowRun | null>;
}

function createFakeBackend(options: FakeBackendOptions = {}) {
  const claimCalls: ClaimWorkflowRunParams[] = [];
  const createCalls: CreateWorkflowRunParams[] = [];
  const completed: { workflowRunId: string; workerId: string }[] = [];
  const failed: { workflowRunId: string; workerId: string }[] = [];
  const subscribers: OnSubscribed[] = [];

  const unexpected = (name: string) => async () => {
    throw new Error(`Unexpected ${name} call`);
  };

  const backend = {
    async subscribe(callback) {
      subscribers.push(callback);
    },
    async publish() {},
    async createWorkflowRun(params) {
      createCalls.push({ ...params });
      return makeRun({
        workflowName: params.workflowName,
        version: params.version,
        queue: params.queue ?? "default",
      });
    },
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
      completed.push({ workflowRunId: params.workflowRunId, workerId: params.workerId });
      return makeRun({ id: params.workflowRunId, status: "completed" });
    },
    async failWorkflowRun(params) {
      failed.push({ workflowRunId: params.workflowRunId, workerId: params.workerId });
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

  return { backend, claimCalls, createCalls, completed, failed, subscribers };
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
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

describe("Worker 슬롯 상한", () => {
  test("폴링 tick과 pub/sub tick이 겹쳐도 프로세스별 상한과 슬롯별 worker ID를 지킨다", async () => {
    const claimGate = deferred();
    const executionGate = deferred();
    let running = 0;
    let maxRunning = 0;

    const fake = createFakeBackend({
      claim: async (params) => {
        await claimGate.promise;
        return makeRun({ workflowName: "slow", workerId: params.workerId });
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    client.defineWorkflow({ name: "slow" }, async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await executionGate.promise;
      running--;
      return "done";
    });

    const worker = client.newWorker({ concurrency: 2, usePubSub: true, listenDelay: 0 });
    await worker.start();
    await waitFor(() => fake.subscribers.length === 1);

    // 폴링 루프가 이미 슬롯을 예약한 상태에서 직접 tick과 알림 tick을 겹쳐 호출합니다.
    const subscriber = fake.subscribers[0];
    if (!subscriber) throw new Error("구독 콜백이 없음");
    const extraTicks = Promise.all([
      worker.tick(),
      worker.tick(),
      Promise.resolve(subscriber(ok(null))),
    ]);

    claimGate.resolve();
    await waitFor(() => running === 2);
    await extraTicks;
    await sleep(150); // 폴링 루프가 여러 번 돌 시간을 줍니다.

    expect(fake.claimCalls).toHaveLength(2);
    expect(new Set(fake.claimCalls.map((call) => call.workerId)).size).toBe(2);
    expect(maxRunning).toBe(2);

    executionGate.resolve();
    await waitFor(() => fake.completed.length === 2);
    await worker.stop();

    // 완료된 두 실행은 서로 다른 슬롯의 worker ID로 완료 처리됩니다.
    expect(new Set(fake.completed.map((c) => c.workerId)).size).toBe(2);
    expect(maxRunning).toBe(2);
  });

  test("claim이 실패해도 슬롯을 반납해 다음 tick에서 다시 claim한다", async () => {
    let attempt = 0;
    const fake = createFakeBackend({
      claim: async () => {
        attempt++;
        if (attempt === 1) throw new Error("일시적 DB 오류");
        return null;
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    const worker = client.newWorker({ concurrency: 1 });

    await expect(worker.tick()).rejects.toThrow("일시적 DB 오류");
    await expect(worker.tick()).resolves.toBe(0);
    expect(fake.claimCalls).toHaveLength(2);

    // 반납이 누락되면 stop()이 끝나지 않습니다.
    await worker.stop();
  });

  test("실행이 끝나기 전에 stop()은 반환하지 않는다", async () => {
    const executionGate = deferred();
    let claimed = false;
    const fake = createFakeBackend({
      claim: async (params) => {
        if (claimed) return null;
        claimed = true;
        return makeRun({ workflowName: "blocking", workerId: params.workerId });
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    client.defineWorkflow({ name: "blocking" }, async () => {
      await executionGate.promise;
      return null;
    });
    const worker = client.newWorker();

    expect(await worker.tick()).toBe(1);
    let stopped = false;
    const stopping = worker.stop().then(() => {
      stopped = true;
    });
    await sleep(150);
    expect(stopped).toBe(false);

    executionGate.resolve();
    await stopping;
    expect(fake.completed).toHaveLength(1);
  });
});

describe("Worker claim 조건", () => {
  test("큐를 지정하지 않은 워커는 default 큐와 등록된 정확한 쌍만 요청한다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });
    client.defineWorkflow({ name: "plain" }, () => null);
    client.defineWorkflow({ name: "versioned", version: "v1" }, () => null);
    client.defineWorkflow({ name: "versioned", version: "" }, () => null);
    client.defineWorkflow({ name: "ai-task", queue: "ai" }, () => null);

    const worker = client.newWorker();
    await worker.tick();

    expect(fake.claimCalls).toHaveLength(1);
    expect(fake.claimCalls[0]?.queue).toBe("default");
    // 큐는 실행 행에 저장된 값으로 거르므로, 다른 큐로 정의된 워크플로도 쌍 목록에는 포함합니다.
    expect(fake.claimCalls[0]?.workflows).toEqual([
      { name: "plain", version: null },
      { name: "versioned", version: "v1" },
      { name: "versioned", version: "" },
      { name: "ai-task", version: null },
    ]);
  });

  test("지정한 큐만 요청하고 등록된 워크플로가 없으면 빈 목록을 넘긴다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });

    const worker = client.newWorker({ queue: "ai", concurrency: 2 });
    await worker.tick();

    expect(fake.claimCalls).toHaveLength(2);
    for (const call of fake.claimCalls) {
      expect(call.queue).toBe("ai");
      expect(call.workflows).toEqual([]);
    }
  });

  test("잘못된 큐 이름의 워커는 만들 수 없다", () => {
    const client = new OpenWorkflow({ backend: createFakeBackend().backend });

    expect(() => client.newWorker({ queue: "" })).toThrow("Invalid workflow queue name");
    expect(() => client.newWorker({ queue: "ai " })).toThrow("Invalid workflow queue name");
  });

  test("claim 직후 등록이 해제돼도 claim에 쓴 복사본의 구현으로 실행한다", async () => {
    const claimGate = deferred();
    let executedWith: string | null = null;
    const fake = createFakeBackend({
      claim: async (params) => {
        await claimGate.promise;
        return makeRun({ workflowName: "hmr", version: "v1", workerId: params.workerId });
      },
    });
    const client = new OpenWorkflow({ backend: fake.backend });
    client.defineWorkflow({ name: "hmr", version: "v1" }, () => {
      executedWith = "original";
      return null;
    });

    const worker = client.newWorker();
    const ticking = worker.tick();
    // claim 요청이 나간 뒤 HMR처럼 등록을 해제하고 다시 등록합니다.
    client.unregisterWorkflow("hmr", "v1");
    claimGate.resolve();

    expect(await ticking).toBe(1);
    await waitFor(() => fake.completed.length === 1);
    expect(executedWith).toBe("original");
    expect(fake.failed).toHaveLength(0);
    expect(fake.claimCalls[0]?.workflows).toEqual([{ name: "hmr", version: "v1" }]);
    await worker.stop();
  });

  test("다음 tick부터는 바뀐 등록 상태로 claim 조건을 만든다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });
    client.defineWorkflow({ name: "before" }, () => null);
    const worker = client.newWorker();

    await worker.tick();
    client.unregisterWorkflow("before", null);
    client.defineWorkflow({ name: "after", version: "v2" }, () => null);
    await worker.tick();

    expect(fake.claimCalls.map((call) => call.workflows)).toEqual([
      [{ name: "before", version: null }],
      [{ name: "after", version: "v2" }],
    ]);
  });
});

describe("runWorkflow 큐 배정", () => {
  test("등록되지 않은 원격 생산자는 명시한 큐를 쓰고, 없으면 default를 쓴다", async () => {
    const fake = createFakeBackend();
    const producer = new OpenWorkflow({ backend: fake.backend });

    const explicit = await producer.runWorkflow(declareWorkflow({ name: "remote", queue: "ai" }));
    const fallback = await producer.runWorkflow(declareWorkflow({ name: "remote" }));

    expect(fake.createCalls.map((call) => call.queue)).toEqual(["ai", "default"]);
    expect(explicit.workflowRun.queue).toBe("ai");
    expect(fallback.workflowRun.queue).toBe("default");
  });

  test("이름과 버전만 넘기면 등록된 정의의 큐를 따른다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });
    const runnable = client.defineWorkflow(
      { name: "reminder", version: "v1", queue: "notification" },
      () => null,
    );

    await runnable.run();
    await client.runWorkflow({ name: "reminder", version: "v1" });
    // 버전이 다르면 등록된 정의가 아니므로 기본 큐를 씁니다.
    await client.runWorkflow({ name: "reminder", version: "v2" });
    // 명시한 큐가 등록된 정의보다 우선합니다.
    await client.runWorkflow({ name: "reminder", version: "v1", queue: "ai" });

    expect(fake.createCalls.map((call) => [call.version, call.queue])).toEqual([
      ["v1", "notification"],
      ["v1", "notification"],
      ["v2", "default"],
      ["v1", "ai"],
    ]);
  });

  test("빈 문자열 버전은 null과 구분해 그대로 저장한다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });
    client.defineWorkflow({ name: "empty", version: "", queue: "ai" }, () => null);

    await client.runWorkflow({ name: "empty", version: "" });
    await client.runWorkflow({ name: "empty" });

    expect(fake.createCalls.map((call) => [call.version, call.queue])).toEqual([
      ["", "ai"],
      [null, "default"],
    ]);
  });

  test("scheduleKey는 지정한 경우에만 전달한다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });
    const spec = declareWorkflow({ name: "cron" });

    await client.runWorkflow(spec, undefined, {
      scheduleKey: JSON.stringify(["cron", "daily", "2026-01-01T00:00:00.000Z"]),
    });
    await client.runWorkflow(spec);

    expect(fake.createCalls[0]?.scheduleKey).toBe('["cron","daily","2026-01-01T00:00:00.000Z"]');
    expect(fake.createCalls[1]?.scheduleKey).toBeUndefined();
  });

  test("잘못된 큐나 빈 scheduleKey는 실행 행을 만들기 전에 거부한다", async () => {
    const fake = createFakeBackend();
    const client = new OpenWorkflow({ backend: fake.backend });

    await expect(client.runWorkflow(declareWorkflow({ name: "bad", queue: "" }))).rejects.toThrow(
      "Invalid workflow queue name",
    );
    await expect(
      client.runWorkflow(declareWorkflow({ name: "bad" }), undefined, { scheduleKey: "" }),
    ).rejects.toThrow("scheduleKey must be a non-empty string");
    expect(fake.createCalls).toHaveLength(0);
  });
});
