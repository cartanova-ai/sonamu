import { BackendPostgres } from "@sonamu-kit/tasks";
import { schedule as cronSchedule } from "node-cron";
import { createTask } from "node-cron";
import { type TaskContext } from "node-cron";
import { afterEach, describe, expect, it, vi } from "vitest";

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

type FakeTask = ReturnType<typeof cronSchedule>;

function setup(
  tasks: Parameters<typeof resolveWorkflowRuntimeOptions>[0],
  createTask: (expression: string, callback: CapturedCron["callback"], name: string) => FakeTask = (
    expression,
    callback,
    name,
  ) => cronSchedule(expression, callback, { name }),
) {
  const backend = new RecordingBackend();
  const crons: CapturedCron[] = [];
  const manager = new WorkflowManager(
    {},
    false,
    resolveWorkflowRuntimeOptions(tasks, { env: {}, defaultEnabled: false, cpuCount: 4 }),
    {
      backend,
      scheduleCron: (expression, callback, name) => {
        const task = createTask(expression, callback, name);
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

// 테스트에서 직접 풀어 주는 대기 지점
function gate() {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// 시작, 중지, 정리 동작을 테스트에서 제어하는 cron task
function fakeTask(
  overrides: { start?: () => Promise<void>; stop?: () => void; destroy?: () => void } = {},
): FakeTask & { status: string } {
  // 시작하지 않은 실제 task 위에 제어할 동작만 덮어씁니다. 시작하지 않았으므로 타이머는 없습니다.
  const base = createTask(YEARLY, async () => {});
  const task = Object.assign(base, {
    status: "stopped",
    async start() {
      await overrides.start?.();
      task.status = "idle";
    },
    stop() {
      overrides.stop?.();
      task.status = "stopped";
    },
    destroy() {
      overrides.destroy?.();
      task.status = "destroyed";
    },
    getStatus() {
      return task.status;
    },
  });
  return task;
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

  it("backend 초기화 중 destroy()가 호출되면 worker와 cron을 시작하지 않는다", async () => {
    const { backend, crons, manager } = setup({ ...queueTasks, scheduler: { enabled: true } });
    let releaseInit: () => void = () => {};
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    backend.initialize = async () => {
      backend.events.push("backend.initialize");
      await initGate;
    };
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));

    const starting = manager.start();
    const destroying = manager.destroy();
    releaseInit();
    await Promise.all([starting, destroying]);

    expect(crons).toHaveLength(0);
    expect(manager.isSchedulerActive).toBe(false);
    expect(manager.activeWorkerQueues).toEqual([]);
    expect(backend.claimCalls).toBe(0);
    expect(backend.events.filter((event) => event === "backend.stop")).toHaveLength(1);
  });

  it("stopSchedules() 중에 같은 스케줄을 교체해도 활성 cron이 남지 않는다", async () => {
    const { crons, manager } = setup(queueTasks);
    const workflow = metadata();
    await manager.synchronize(new Map([["a.workflow.ts", [workflow]]]));
    await manager.start();
    expect(crons).toHaveLength(1);

    const replacing = manager.scheduleTask(workflow, workflow.schedules[0]);
    const stopping = manager.stopSchedules();
    await Promise.all([replacing, stopping]);

    expect(manager.isSchedulerActive).toBe(false);
    for (const cron of crons) {
      expect(["stopped", "destroyed"]).toContain(cron.task.getStatus());
    }
  });

  it("HMR 동기화와 destroy()가 겹쳐도 활성 cron이 남지 않는다", async () => {
    const { crons, manager } = setup(queueTasks);
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.start();

    const syncing = manager.synchronize(new Map([["a.workflow.ts", [metadata({ id: "wf-1b" })]]]));
    const destroying = manager.destroy();
    await Promise.all([syncing, destroying]);

    for (const cron of crons) {
      expect(["stopped", "destroyed"]).toContain(cron.task.getStatus());
    }
  });

  it("한 워크플로우 안의 중복 스케줄 이름은 거부하고 이전 상태를 유지한다", async () => {
    const { crons, manager } = setup(queueTasks);
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.start();

    const duplicated = metadata({
      id: "wf-1b",
      schedules: [
        { name: "same", expression: YEARLY, input: undefined },
        { name: "same", expression: "0 0 2 1 *", input: undefined },
      ],
    });
    await expect(manager.synchronize(new Map([["a.workflow.ts", [duplicated]]]))).rejects.toThrow(
      /duplicate schedule name "same"/,
    );
    expect(
      manager.workflowDefinitions.map((wf) => [wf.id, wf.schedules.map((s) => s.name)]),
    ).toEqual([["wf-1", ["remind-yearly"]]]);
    expect(crons).toHaveLength(1);
    expect(crons[0].task.getStatus()).not.toBe("destroyed");

    // 표현식이 같아도 이름이 다르면 허용한다
    await manager.synchronize(
      new Map([
        [
          "a.workflow.ts",
          [
            metadata({
              id: "wf-1c",
              schedules: [
                { name: "first", expression: YEARLY, input: undefined },
                { name: "second", expression: YEARLY, input: undefined },
              ],
            }),
          ],
        ],
      ]),
    );
    expect(manager.workflowDefinitions[0].schedules.map((s) => s.name)).toEqual([
      "first",
      "second",
    ]);
    expect(crons.filter((cron) => cron.task.getStatus() !== "destroyed")).toHaveLength(2);
  });

  it("파일 전체에서 이름과 버전이 같은 정의는 거부하고, 버전 null과 빈 문자열은 구분한다", async () => {
    const { backend, manager } = setup(queueTasks);
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));

    await expect(
      manager.synchronize(
        new Map([
          ["a.workflow.ts", [metadata()]],
          ["b.workflow.ts", [metadata({ id: "wf-2", schedules: [] })]],
        ]),
      ),
    ).rejects.toThrow(/"remind" version null is defined more than once/);
    // 기존 파일 안에서 중복이 생겨도 거부하고 이전 등록을 유지한다
    await expect(
      manager.synchronize(
        new Map([
          ["a.workflow.ts", [metadata({ id: "wf-1b" }), metadata({ id: "wf-1c", schedules: [] })]],
        ]),
      ),
    ).rejects.toThrow(/defined more than once/);
    expect(manager.workflowDefinitions.map((wf) => wf.id)).toEqual(["wf-1"]);
    await manager.run({ name: "remind", version: null }, {});
    expect(backend.created).toHaveLength(1);

    await manager.synchronize(
      new Map([
        ["a.workflow.ts", [metadata()]],
        ["b.workflow.ts", [metadata({ id: "wf-2", version: "", schedules: [] })]],
      ]),
    );
    expect(manager.workflowDefinitions.map((wf) => [wf.id, wf.version])).toEqual([
      ["wf-1", null],
      ["wf-2", ""],
    ]);
  });

  it("워크플로우를 다른 파일로 옮기면 이전 정의를 먼저 해제한 뒤 새 정의를 등록한다", async () => {
    const { backend, manager } = setup(queueTasks);
    await manager.synchronize(
      new Map([
        ["a.workflow.ts", [metadata(), metadata({ id: "wf-x", name: "stay", schedules: [] })]],
      ]),
    );

    // a 파일은 남아 있지만 바뀌었고, remind는 새로 추가된 b 파일로 옮겨졌다
    await manager.synchronize(
      new Map([
        ["a.workflow.ts", [metadata({ id: "wf-x2", name: "stay", schedules: [] })]],
        ["b.workflow.ts", [metadata({ id: "wf-1b", queue: "ai" })]],
      ]),
    );
    expect(manager.workflowDefinitions.map((wf) => wf.id).sort()).toEqual(["wf-1b", "wf-x2"]);
    await manager.run({ name: "remind", version: null }, {});
    // 옮겨진 새 정의의 큐로 실행되어야 레지스트리가 새 정의를 가리키는 것이다
    expect(backend.created[0].queue).toBe("ai");
  });

  it("등록 실패는 동기화 예외로 드러나고, 실패한 정의는 기록하지 않아 수정 후 다시 동기화할 수 있다", async () => {
    const { manager } = setup(queueTasks);
    manager.registerWorkflow({
      id: "direct",
      name: "remind",
      version: null,
      function: async () => {},
    });

    await expect(manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]))).rejects.toThrow(
      /Failed to synchronize workflows/,
    );
    expect(manager.workflowDefinitions).toEqual([]);

    await manager.unregisterWorkflow({ id: "direct", name: "remind", version: null });
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    expect(manager.workflowDefinitions.map((wf) => wf.id)).toEqual(["wf-1"]);
  });

  it("cron 등록 중 destroy()가 호출되면 남은 cron을 켜지 않고 켜진 cron도 정리한다", async () => {
    let releaseStart: () => void = () => {};
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const tasks: (FakeTask & { status: string })[] = [];
    const { crons, manager } = setup(queueTasks, () => {
      const task = fakeTask(tasks.length === 0 ? { start: () => startGate } : {});
      tasks.push(task);
      return task;
    });
    const workflow = metadata({
      schedules: [
        { name: "first", expression: YEARLY, input: undefined },
        { name: "second", expression: YEARLY, input: undefined },
      ],
    });
    await manager.synchronize(new Map([["a.workflow.ts", [workflow]]]));

    const starting = manager.start();
    await waitFor(() => crons.length === 1);
    const destroying = manager.destroy();
    expect(manager.isSchedulerActive).toBe(false);
    releaseStart();
    await Promise.all([starting, destroying]);

    expect(crons).toHaveLength(1);
    expect(tasks.map((task) => task.status)).toEqual(["destroyed"]);
  });

  it("unscheduleTask()는 cron 정리 실패를 동기 예외까지 드러내고 다른 스케줄 정리는 계속한다", async () => {
    const tasks: (FakeTask & { status: string })[] = [];
    const { manager } = setup(queueTasks, () => {
      const task = fakeTask(
        tasks.length === 0
          ? {
              stop: () => {
                throw new Error("stop failed");
              },
            }
          : {},
      );
      tasks.push(task);
      return task;
    });
    const shared = { name: "shared", expression: YEARLY, input: undefined };
    await manager.synchronize(
      new Map([
        [
          "a.workflow.ts",
          [
            metadata({ schedules: [shared] }),
            metadata({ id: "wf-2", name: "other", schedules: [shared] }),
          ],
        ],
      ]),
    );
    await manager.start();

    const error = await manager.unscheduleTask("shared").then(
      () => null,
      (e: AggregateError) => e,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect(error?.errors.map((e: Error) => e.message)).toEqual(["stop failed"]);
    // 중지에 실패한 cron도 정리는 시도해야 한다
    expect(tasks[0].status).toBe("destroyed");
    expect(tasks[1].status).toBe("destroyed");
  });

  it("교체 중 이전 cron 정리가 실패하면 늦은 콜백은 실행을 만들지 않고, 재시도와 종료에서 다시 정리한다", async () => {
    let destroyFailures = 1;
    const tasks: (FakeTask & { status: string })[] = [];
    const { backend, crons, manager } = setup(queueTasks, () => {
      const task = fakeTask(
        tasks.length === 0
          ? {
              destroy: () => {
                if (destroyFailures-- > 0) {
                  throw new Error("destroy failed");
                }
              },
            }
          : {},
      );
      tasks.push(task);
      return task;
    });
    const workflow = metadata();
    await manager.synchronize(new Map([["a.workflow.ts", [workflow]]]));
    await manager.start();

    await expect(manager.scheduleTask(workflow, workflow.schedules[0])).rejects.toThrow(
      /Failed to replace scheduled task/,
    );
    expect(tasks[0].status).not.toBe("destroyed");
    await crons[0].callback(cronContext(new Date()));
    expect(backend.created).toHaveLength(0);

    // 재시도하면 새 cron이 등록되고 새 cron만 실행을 만든다
    await manager.scheduleTask(workflow, workflow.schedules[0]);
    expect(crons).toHaveLength(2);
    await crons[0].callback(cronContext(new Date()));
    await crons[1].callback(cronContext(new Date()));
    expect(backend.created).toHaveLength(1);

    await manager.destroy();
    expect(tasks.map((task) => task.status)).toEqual(["destroyed", "destroyed"]);
  });

  it("unscheduleTask()에서 정리가 실패한 cron은 늦은 콜백을 막고 종료 시 다시 정리한다", async () => {
    let destroyFailures = 1;
    const tasks: (FakeTask & { status: string })[] = [];
    const { backend, crons, manager } = setup(queueTasks, () => {
      const task = fakeTask({
        destroy: () => {
          if (destroyFailures-- > 0) {
            throw new Error("destroy failed");
          }
        },
      });
      tasks.push(task);
      return task;
    });
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.start();

    await expect(manager.unscheduleTask("remind-yearly")).rejects.toThrow(
      /Failed to unschedule task/,
    );
    expect(tasks[0].status).not.toBe("destroyed");
    await crons[0].callback(cronContext(new Date()));
    expect(backend.created).toHaveLength(0);

    await manager.destroy();
    expect(tasks[0].status).toBe("destroyed");
  });

  it("cron 시작 실패는 정리가 동기 예외를 던져도 원래 오류로 드러나고 종료 시 다시 정리한다", async () => {
    let destroyFailures = 1;
    const tasks: (FakeTask & { status: string })[] = [];
    const { manager } = setup(queueTasks, () => {
      const task = fakeTask({
        start: () => Promise.reject(new Error("start failed")),
        destroy: () => {
          if (destroyFailures-- > 0) {
            throw new Error("destroy failed");
          }
        },
      });
      tasks.push(task);
      return task;
    });
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));

    const error = await manager.start().then(
      () => null,
      (e: AggregateError) => e,
    );
    expect(error?.errors.map((e: Error) => e.message)).toEqual(["start failed"]);
    expect(tasks[0].status).not.toBe("destroyed");

    await manager.destroy();
    expect(tasks[0].status).toBe("destroyed");
  });

  it("실행 중인 cron 콜백이 스스로 스케줄을 해제해도 stopSchedules()가 교착되지 않는다", async () => {
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const { backend, crons, manager } = setup(queueTasks, () => fakeTask());
    const oneShot = {
      name: "one-shot",
      expression: YEARLY,
      input: async () => {
        markEntered();
        await gate;
        await manager.unscheduleTask("one-shot");
        return {};
      },
    };
    await manager.synchronize(new Map([["a.workflow.ts", [metadata({ schedules: [oneShot] })]]]));
    await manager.start();

    const running = crons[0].callback(cronContext(new Date()));
    await entered;
    const stopping = manager.stopSchedules();
    releaseGate();
    const completed = await Promise.race([
      Promise.all([running, stopping]).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    expect(completed).toBe(true);
    // 중지 전에 발화한 회차는 등록을 마칩니다.
    expect(backend.created).toHaveLength(1);
  });

  it("start() 전에 직접 scheduleTask()로 등록한 스케줄은 기존 setupWorker 경로에서 시작 후 cron으로 등록한다", async () => {
    const { crons, manager } = setup(undefined);
    manager.setupWorker({ usePubSub: false });
    manager.registerWorkflow({
      id: "direct",
      name: "direct",
      version: null,
      function: async () => {},
    });
    await manager.scheduleTask(
      { id: "direct", name: "direct", version: null },
      { name: "direct-yearly", expression: YEARLY, input: undefined },
    );
    expect(crons).toHaveLength(0);

    await manager.startWorker();
    expect(crons.map((cron) => cron.expression)).toEqual([YEARLY]);
    expect(manager.activeWorkerQueues).toEqual(["default"]);
  });

  it("queue를 생략한 직접 스케줄은 같은 이름과 버전으로 등록된 워크플로우의 큐로 실행한다", async () => {
    const { backend, crons, manager } = setup(queueTasks);
    manager.registerWorkflow({
      id: "direct",
      name: "direct",
      version: "v1",
      queue: "ai",
      function: async () => {},
    });
    await manager.start();
    await manager.scheduleTask(
      { id: "direct", name: "direct", version: "v1" },
      { name: "direct-yearly", expression: YEARLY, input: {} },
    );
    await crons[0].callback(cronContext(new Date()));
    expect(backend.created.map((run) => [run.workflowName, run.queue])).toEqual([["direct", "ai"]]);
  });

  it("scheduler가 꺼져 있거나 backend가 준비되기 전에는 직접 스케줄도 cron을 등록하지 않는다", async () => {
    const disabled = setup({ ...queueTasks, scheduler: { enabled: false } });
    const schedule = metadata().schedules[0];
    await disabled.manager.scheduleTask(metadata(), schedule);
    await disabled.manager.start();
    await disabled.manager.scheduleTask(metadata(), schedule);
    expect(disabled.crons).toHaveLength(0);

    const { backend, crons, manager } = setup({ ...queueTasks, scheduler: { enabled: true } });
    const init = gate();
    backend.initialize = () => init.promise;
    const starting = manager.start();
    await manager.scheduleTask(metadata(), schedule);
    expect(crons).toHaveLength(0);
    init.release();
    await starting;
    expect(crons).toHaveLength(1);
  });

  it("시작 전 교체와 해제를 반영하고, 동기화한 정의와 같은 스케줄이나 HMR 교체로 cron이 중복되지 않는다", async () => {
    const { crons, manager } = setup(queueTasks);
    const workflow = metadata();
    await manager.synchronize(new Map([["a.workflow.ts", [workflow]]]));
    // 동기화한 스케줄과 같은 워크플로우 ID와 이름이면 교체한다
    await manager.scheduleTask(workflow, { ...workflow.schedules[0], expression: "0 0 2 1 *" });
    await manager.scheduleTask(
      { id: "direct", name: "direct", version: null },
      { name: "gone", expression: YEARLY, input: undefined },
    );
    await manager.unscheduleTask("gone");

    await manager.start();
    expect(crons.map((cron) => cron.expression)).toEqual(["0 0 2 1 *"]);

    await manager.synchronize(new Map([["a.workflow.ts", [metadata({ id: "wf-1b" })]]]));
    const active = crons.filter((cron) => cron.task.getStatus() !== "destroyed");
    expect(active.map((cron) => cron.expression)).toEqual([YEARLY]);
  });

  it("backend 초기화 중 stopWorker()가 마지막 요청이면 worker를 켜지 않고, 이후 startWorker()로 다시 켠다", async () => {
    const { backend, manager } = setup({
      queues: { default: { concurrency: 1 } },
      enableWorker: true,
    });
    const init = gate();
    backend.initialize = () => init.promise;

    const starting = manager.startWorker();
    const stopping = manager.stopWorker();
    init.release();
    await Promise.all([starting, stopping]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.activeWorkerQueues).toEqual([]);
    expect(backend.claimCalls).toBe(0);

    await manager.startWorker();
    expect(manager.activeWorkerQueues).toEqual(["default"]);
  });

  it("cron 등록 중 stopWorker()가 마지막 요청이면 startWorker()가 worker를 다시 켜지 않는다", async () => {
    const cronStart = gate();
    const entered = gate();
    const { manager } = setup({ ...queueTasks, scheduler: { enabled: true } }, () =>
      fakeTask({
        start: async () => {
          entered.release();
          await cronStart.promise;
        },
      }),
    );
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));

    const starting = manager.startWorker();
    await entered.promise;
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
    const stopping = manager.stopWorker();
    cronStart.release();
    await Promise.all([starting, stopping]);
    expect(manager.activeWorkerQueues).toEqual([]);
  });

  it("backend 초기화에 실패하면 정리 후 정의와 스케줄 요청을 유지한 채 다시 시작할 수 있다", async () => {
    const { backend, crons, manager } = setup({ ...queueTasks, scheduler: { enabled: true } });
    let failures = 1;
    backend.initialize = async () => {
      backend.events.push("backend.initialize");
      if (failures-- > 0) {
        throw new Error("init failed");
      }
    };
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.scheduleTask(
      { id: "direct", name: "direct", version: null },
      { name: "direct-yearly", expression: YEARLY, input: undefined },
    );

    await expect(manager.start()).rejects.toThrow("init failed");
    expect(await manager.rollbackFailedStart()).toBe(true);

    await manager.start();
    expect(crons).toHaveLength(2);
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
    expect(manager.workflowDefinitions.map((wf) => wf.id)).toEqual(["wf-1"]);
    expect(backend.events).toEqual(["backend.initialize", "backend.initialize"]);

    // 시작에 성공했거나 정리된 manager는 되돌리지 않는다
    expect(await manager.rollbackFailedStart()).toBe(false);
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
    await manager.destroy();
    expect(await manager.rollbackFailedStart()).toBe(false);
    await expect(manager.start()).rejects.toThrow(/destroyed/);
  });

  it("cron 등록에 실패하면 먼저 뜬 worker와 cron을 정리해 되돌리고, 다시 시작하면 한 번만 등록한다", async () => {
    let cronFailures = 1;
    const { crons, manager } = setup({ ...queueTasks, scheduler: { enabled: true } }, () =>
      fakeTask({
        start: async () => {
          if (cronFailures-- > 0) {
            throw new Error("cron failed");
          }
        },
      }),
    );
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));

    await expect(manager.start()).rejects.toThrow(/Failed to register workflow schedules/);
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
    expect(await manager.rollbackFailedStart()).toBe(true);
    expect(manager.activeWorkerQueues).toEqual([]);

    await manager.start();
    expect(crons.map((cron) => cron.task.getStatus())).toEqual(["destroyed", "idle"]);
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
  });

  it("되돌리기 중 한 정리 단계가 실패해도 나머지 정리를 계속하고 되돌린다", async () => {
    let cronFailures = 1;
    const { manager } = setup({ ...queueTasks, scheduler: { enabled: true } }, () =>
      fakeTask({
        start: async () => {
          if (cronFailures-- > 0) {
            throw new Error("cron failed");
          }
        },
      }),
    );
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await expect(manager.start()).rejects.toThrow(/Failed to register workflow schedules/);

    vi.spyOn(manager, "stopSchedules").mockRejectedValueOnce(new Error("stop failed"));
    expect(await manager.rollbackFailedStart()).toBe(true);
    expect(manager.activeWorkerQueues).toEqual([]);
    await manager.start();
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
    expect(manager.isSchedulerActive).toBe(true);
  });

  it("되돌리기에서 cron 정리가 실패해도 되돌리고, 남은 cron은 늦은 콜백을 막고 종료 시 다시 정리한다", async () => {
    let destroyFailures = 1;
    const tasks: (FakeTask & { status: string })[] = [];
    const { backend, crons, manager } = setup(
      { ...queueTasks, scheduler: { enabled: true } },
      () => {
        const index = tasks.length;
        const task = fakeTask({
          // 첫 cron은 정상 시작하지만 정리에 한 번 실패하고, 두 번째 cron은 시작에 실패합니다.
          start: index === 1 ? () => Promise.reject(new Error("cron failed")) : undefined,
          destroy:
            index === 0
              ? () => {
                  if (destroyFailures-- > 0) {
                    throw new Error("destroy failed");
                  }
                }
              : undefined,
        });
        tasks.push(task);
        return task;
      },
    );
    const workflow = metadata({
      schedules: [
        { name: "first", expression: YEARLY, input: undefined },
        { name: "second", expression: YEARLY, input: undefined },
      ],
    });
    await manager.synchronize(new Map([["a.workflow.ts", [workflow]]]));
    await expect(manager.start()).rejects.toThrow(/Failed to register workflow schedules/);

    expect(await manager.rollbackFailedStart()).toBe(true);
    expect(tasks[0].status).toBe("stopped");
    await manager.start();
    expect(tasks.map((task) => task.status)).toEqual(["stopped", "destroyed", "idle", "idle"]);
    // 정리에 실패한 이전 cron은 실행을 만들지 않고 새 cron만 실행을 만든다
    await crons[0].callback(cronContext(new Date()));
    await crons[2].callback(cronContext(new Date()));
    expect(backend.created).toHaveLength(1);

    await manager.destroy();
    expect(tasks.map((task) => task.status)).toEqual([
      "destroyed",
      "destroyed",
      "destroyed",
      "destroyed",
    ]);
  });

  it("시작 전 destroySchedules()로 취소한 스케줄 요청은 이후 시작에서 등록하지 않는다", async () => {
    const { crons, manager } = setup(queueTasks);
    await manager.synchronize(new Map([["a.workflow.ts", [metadata()]]]));
    await manager.scheduleTask(
      { id: "direct", name: "direct", version: null },
      { name: "direct-yearly", expression: YEARLY, input: undefined },
    );
    await manager.destroySchedules();
    await manager.start();
    expect(crons).toHaveLength(0);
  });

  it("시작 전에 호출한 stopWorker()는 이후 start()의 worker 시작을 막지 않는다", async () => {
    const { manager } = setup(queueTasks);
    await manager.stopWorker();
    await manager.start();
    expect(manager.activeWorkerQueues).toEqual(["default", "ai"]);
  });
});
