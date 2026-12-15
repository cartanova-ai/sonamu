import { BackendPostgres } from "@sonamu-kit/tasks";
import { schedule as cronSchedule } from "node-cron";
import { type TaskContext } from "node-cron";
import { afterEach, describe, expect, it } from "vitest";

import { type WorkflowMetadata } from "../decorator";
import { resolveWorkflowRuntimeOptions } from "../runtime-options";
import { WorkflowManager } from "../workflow-manager";

type CreateParams = Parameters<BackendPostgres["createWorkflowRun"]>[0];
type ClaimParams = Parameters<BackendPostgres["claimWorkflowRun"]>[0];
type CreatedRun = Awaited<ReturnType<BackendPostgres["createWorkflowRun"]>>;

// DB 없이 WorkflowManager의 생명주기와 실행 생성 인자를 관찰하는 backend
class RecordingBackend extends BackendPostgres {
  readonly events: string[] = [];
  readonly created: CreateParams[] = [];
  readonly claimedQueues = new Set<string>();
  claimCalls = 0;
  claimsInFlight = 0;
  maxClaimsInFlight = 0;
  #claimGate: Promise<void> = Promise.resolve();

  // 풀어줄 때까지 claim을 붙잡아 worker 중지를 지연시킵니다.
  holdClaims(): () => void {
    let release: () => void = () => {};
    this.#claimGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  constructor() {
    super({}, { runMigrations: false, usePubSub: false });
  }

  override async initialize() {
    this.events.push("backend.initialize");
  }

  override async stop() {
    this.events.push("backend.stop");
  }

  override async subscribe() {}

  override async claimWorkflowRun(params: ClaimParams) {
    this.claimedQueues.add(params.queue ?? "default");
    this.claimCalls += 1;
    this.claimsInFlight += 1;
    this.maxClaimsInFlight = Math.max(this.maxClaimsInFlight, this.claimsInFlight);
    await this.#claimGate;
    this.claimsInFlight -= 1;
    return null;
  }

  override async createWorkflowRun(params: CreateParams): Promise<CreatedRun> {
    this.created.push(params);
    const now = new Date();
    return {
      namespaceId: "test",
      id: String(this.created.length),
      workflowName: params.workflowName,
      version: params.version,
      queue: params.queue ?? "default",
      status: "pending",
      idempotencyKey: null,
      config: {},
      context: null,
      input: params.input,
      output: null,
      error: null,
      attempts: 0,
      parentStepAttemptNamespaceId: null,
      parentStepAttemptId: null,
      workerId: null,
      availableAt: null,
      deadlineAt: null,
      startedAt: null,
      finishedAt: null,
      createdAt: now,
      updatedAt: now,
    };
  }
}

type CapturedCron = {
  expression: string;
  callback: (ctx: TaskContext) => Promise<void>;
  task: ReturnType<typeof cronSchedule>;
};

// 테스트 중에는 발화하지 않는 연 1회 표현식
const YEARLY = "0 0 1 1 *";
const managers: WorkflowManager[] = [];

function setup(tasks: Parameters<typeof resolveWorkflowRuntimeOptions>[0]) {
  const backend = new RecordingBackend();
  const crons: CapturedCron[] = [];
  const manager = new WorkflowManager(
    {},
    false,
    resolveWorkflowRuntimeOptions(tasks, { env: {}, defaultEnabled: false, cpuCount: 4 }),
    {
      backend,
      scheduleCron: (expression, callback, name) => {
        const task = cronSchedule(expression, callback, { name });
        crons.push({ expression, callback, task });
        return task;
      },
    },
  );
  managers.push(manager);
  return { backend, crons, manager };
}

function metadata(overrides: Partial<WorkflowMetadata> = {}): WorkflowMetadata {
  return {
    type: "workflow",
    id: "wf-1",
    name: "remind",
    version: null,
    queue: "default",
    schema: undefined,
    schedules: [{ name: "remind-yearly", expression: YEARLY, input: { a: 1 } }],
    fn: async () => {},
    ...overrides,
  };
}

function cronContext(date: Date): TaskContext {
  return { date, dateLocalIso: date.toISOString(), triggeredAt: new Date() };
}

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 100 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
}

const queueTasks = {
  queues: { default: { concurrency: 1 }, ai: { concurrency: 2 } },
  worker: { enabled: true },
};

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.destroy()));
});

describe("WorkflowManager", () => {
  it("큐마다 독립된 worker를 시작하고 각 worker는 자기 큐만 가져간다", async () => {
    const { backend, manager } = setup(queueTasks);
    await manager.start();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(backend.events[0]).toBe("backend.initialize");
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
    expect(Array.from(backend.claimedQueues).sort()).toEqual(["ai", "default"]);
  });

  it("start() 전 동기화에서는 cron을 등록하지 않고, 시작 후 등록한다", async () => {
    const { crons, manager } = setup(queueTasks);
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    expect(crons).toHaveLength(0);

    await manager.start();
    expect(crons.map((cron) => cron.expression)).toEqual([YEARLY]);
    expect(manager.isSchedulerActive).toBe(true);
  });

  it("scheduler가 꺼진 프로세스는 cron을 등록하지 않는다", async () => {
    const { crons, manager } = setup({ ...queueTasks, scheduler: { enabled: false } });
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.start();
    expect(crons).toHaveLength(0);
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
  });

  it("worker 없이 scheduler만 켤 수 있다", async () => {
    const { crons, manager } = setup({
      ...queueTasks,
      worker: { enabled: false },
      scheduler: { enabled: true },
    });
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.start();
    expect(manager.activeWorkerQueues).toEqual([]);
    expect(crons).toHaveLength(1);
  });

  it("cron 실행은 예정 시각 기반 scheduleKey와 워크플로우 큐로 등록한다", async () => {
    const { backend, crons, manager } = setup(queueTasks);
    await manager.synchronize(
      new Map([["a.workflow.ts", [metadata({ queue: "ai", version: "v2" })]]]),
    );
    await manager.start();

    await crons[0].callback(cronContext(new Date("2026-01-02T03:04:00.000Z")));
    expect(backend.created).toEqual([
      expect.objectContaining({
        workflowName: "remind",
        version: "v2",
        queue: "ai",
        input: { a: 1 },
        scheduleKey: '["remind","remind-yearly","2026-01-02T03:04:00.000Z"]',
      }),
    ]);
  });

  it("deduplicate가 false면 scheduleKey 없이 등록한다", async () => {
    const { backend, crons, manager } = setup({ ...queueTasks, scheduler: { deduplicate: false } });
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.start();
    await crons[0].callback(cronContext(new Date()));
    expect(backend.created[0].scheduleKey).toBeUndefined();
  });

  it("수동 실행은 scheduleKey 없이 등록된 큐를 따르고, 미등록 워크플로우는 명시한 큐 또는 default를 쓴다", async () => {
    const { backend, manager } = setup(queueTasks);
    await manager.synchronize(new Map([["a.workflow.ts", [metadata({ queue: "ai" })]]]));

    await manager.run({ name: "remind", version: null }, { a: 1 });
    await manager.run({ name: "unknown", version: "v1", queue: "ai" }, { a: 2 });
    await manager.run({ name: "unknown", version: "v1" }, { a: 3 });
    expect(backend.created.map((run) => [run.queue, run.scheduleKey])).toEqual([
      ["ai", undefined],
      ["ai", undefined],
      ["default", undefined],
    ]);
  });

  it("registerWorkflow로 직접 등록한 워크플로우도 등록 큐로 수동 실행된다", async () => {
    const { backend, manager } = setup(queueTasks);
    manager.registerWorkflow({
      id: "direct",
      name: "direct",
      version: null,
      queue: "ai",
      function: async () => {},
    });
    await manager.run({ name: "direct", version: null }, {});
    expect(backend.created[0].queue).toBe("ai");
  });

  it("정의되지 않은 큐나 잘못된 cron이 있으면 등록을 바꾸기 전에 예외를 던진다", async () => {
    const { manager } = setup(queueTasks);
    await expect(
      manager.synchronize(
        new Map([
          ["a.workflow.ts", [metadata()]],
          ["b.workflow.ts", [metadata({ id: "wf-2", name: "other", queue: "toString" })]],
        ]),
      ),
    ).rejects.toThrow(/queue "toString", which is not defined/);
    await expect(
      manager.synchronize(
        new Map([
          [
            "a.workflow.ts",
            [metadata({ schedules: [{ name: "bad", expression: "invalid", input: undefined }] })],
          ],
        ]),
      ),
    ).rejects.toThrow(/invalid cron expression/);
    expect(manager.workflowDefinitions).toEqual([]);
  });

  it("workflowDefinitions는 큐를 노출한다", async () => {
    const { manager } = setup(queueTasks);
    await manager.synchronize(new Map([["a.workflow.ts", [metadata({ queue: "ai" })]]]));
    expect(manager.workflowDefinitions[0]).toEqual(expect.objectContaining({ queue: "ai" }));
  });

  it("destroy()는 여러 번 호출해도 한 번만 정리한다", async () => {
    const { backend, manager } = setup(queueTasks);
    await manager.start();
    await Promise.all([manager.destroy(), manager.destroy()]);
    await manager.destroy();
    expect(backend.events.filter((event) => event === "backend.stop")).toHaveLength(1);
    expect(manager.activeWorkerQueues).toEqual([]);
    await expect(manager.start()).rejects.toThrow(/destroyed/);
  });

  it("stopWorker() 후 startWorker()를 호출하면 worker를 다시 시작한다", async () => {
    const { backend, manager } = setup({ enableWorker: true });
    await manager.startWorker();
    await manager.stopWorker();
    expect(manager.activeWorkerQueues).toEqual([]);
    await manager.startWorker();
    expect(manager.activeWorkerQueues).toEqual(["default"]);
    expect(backend.events.filter((event) => event === "backend.initialize")).toHaveLength(1);
  });
  it("중지 중에 startWorker()를 호출해도 이전 풀이 끝난 뒤에 새 풀을 시작한다", async () => {
    const { backend, manager } = setup({
      queues: { default: { concurrency: 1 } },
      enableWorker: true,
    });
    const release = backend.holdClaims();
    await manager.start();
    await waitFor(() => backend.claimsInFlight === 1);

    const stopping = manager.stopWorker();
    const restarting = manager.startWorker();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 이전 풀의 claim이 끝나지 않았으므로 새 풀이 claim을 시작하면 안 됩니다.
    expect(backend.claimCalls).toBe(1);

    release();
    await Promise.all([stopping, restarting]);
    await waitFor(() => backend.claimCalls > 1);
    expect(backend.maxClaimsInFlight).toBe(1);
    expect(manager.activeWorkerQueues).toEqual(["default"]);
  });

  it("stopWorker()와 destroy()가 겹쳐도 worker가 끝난 뒤 backend를 닫고 다시 시작하지 않는다", async () => {
    const { backend, manager } = setup({
      queues: { default: { concurrency: 1 } },
      enableWorker: true,
    });
    const release = backend.holdClaims();
    await manager.start();
    await waitFor(() => backend.claimsInFlight === 1);

    const stopping = manager.stopWorker();
    const destroying = manager.destroy();
    const restarting = manager.startWorker().catch((error: Error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(backend.events).not.toContain("backend.stop");

    release();
    await Promise.all([stopping, destroying]);
    expect(await restarting).toMatch(/destroyed/);
    expect(backend.events.filter((event) => event === "backend.stop")).toHaveLength(1);
    expect(manager.activeWorkerQueues).toEqual([]);
    expect(backend.claimCalls).toBe(1);
  });

  it("종료 시 실행 중인 cron 콜백을 기다린 뒤 backend를 닫고, 종료 후 발화한 콜백은 등록하지 않는다", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { backend, crons, manager } = setup(queueTasks);
    const slow = {
      name: "slow",
      expression: YEARLY,
      input: async () => {
        await gate;
        backend.events.push("input.resolved");
        return { slow: true };
      },
    };
    await manager.synchronize(new Map([["a.workflow.ts", [metadata({ schedules: [slow] })]]]));
    await manager.start();

    const inflight = crons[0].callback(cronContext(new Date("2026-01-01T00:00:00.000Z")));
    const destroying = manager.destroy();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(backend.events).not.toContain("backend.stop");
    release();
    await Promise.all([inflight, destroying]);
    expect(backend.events.indexOf("input.resolved")).toBeLessThan(
      backend.events.indexOf("backend.stop"),
    );
    // 종료 전에 발화한 회차는 backend가 열려 있는 동안 등록을 마칩니다.
    expect(backend.created).toHaveLength(1);

    await crons[0].callback(cronContext(new Date()));
    expect(backend.created).toHaveLength(1);
  });

  it("기존 setupWorker 경로는 default 큐 worker와 scheduler를 켠다", async () => {
    const { crons, manager } = setup(undefined);
    manager.setupWorker({ concurrency: 3, usePubSub: false, listenDelay: 100 });
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.start();
    expect(manager.activeWorkerQueues).toEqual(["default"]);
    expect(manager.runtimeOptions.queues.default.concurrency).toBe(3);
    expect(crons).toHaveLength(1);
  });
});
