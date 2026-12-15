import { randomUUID } from "node:crypto";

import { camelize } from "inflection";
import knex from "knex";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { type JsonValue } from "../core/json";
import { KNEX_GLOBAL_CONFIG } from "../testing/connection";
import { BackendPostgres } from "./backend";
import { testBackend } from "./backend.testsuite";
import { DEFAULT_SCHEMA } from "./base";
import { PostgresPubSub } from "./pubsub";

testBackend<BackendPostgres>({
  setup: async () => {
    const backend = new BackendPostgres(KNEX_GLOBAL_CONFIG, {
      namespaceId: randomUUID(),
      runMigrations: false,
    });
    await backend.initialize();
    return backend;
  },
  teardown: async (backend) => {
    await backend.stop();
  },
});

describe("BackendPostgres", () => {
  const namespaceId = randomUUID();
  const db = knex(KNEX_GLOBAL_CONFIG);
  let backend: BackendPostgres;

  beforeAll(async () => {
    backend = new BackendPostgres(KNEX_GLOBAL_CONFIG, {
      namespaceId,
      runMigrations: false,
    });
    await backend.initialize();
  });

  afterAll(async () => {
    await backend.stop();
    await db.destroy();
  });

  test("leaves deprecated succeeded function step attempts unchanged when reclaiming", async () => {
    const firstWorker = randomUUID();
    const workflowRun = await backend.createWorkflowRun({
      workflowName: randomUUID(),
      version: null,
      idempotencyKey: null,
      config: {},
      context: null,
      input: null,
      availableAt: null,
      deadlineAt: null,
    });
    const claimed = await backend.claimWorkflowRun({
      workerId: firstWorker,
      leaseDurationMs: 5,
    });
    if (!claimed) {
      throw new Error("expected workflow run to be claimed");
    }
    const stepAttempt = await backend.createStepAttempt({
      workflowRunId: workflowRun.id,
      workerId: firstWorker,
      stepName: "deprecated-succeeded-step",
      kind: "function",
      config: {},
      context: null,
    });

    const [succeeded] = await db
      .withSchema(DEFAULT_SCHEMA)
      .table("step_attempts")
      .where("namespace_id", namespaceId)
      .where("id", stepAttempt.id)
      .update({
        status: "succeeded",
        output: JSON.stringify({ ok: true }),
        finished_at: db.fn.now(),
        updated_at: db.fn.now(),
      })
      .returning("*");
    if (!succeeded) {
      throw new Error("expected step attempt fixture to update");
    }
    const succeededAttempt = await backend.getStepAttempt({
      stepAttemptId: stepAttempt.id,
    });
    if (!succeededAttempt) {
      throw new Error("expected succeeded step attempt fixture");
    }

    await sleep(10);
    await backend.claimWorkflowRun({
      workerId: randomUUID(),
      leaseDurationMs: 100,
    });

    const got = await backend.getStepAttempt({
      stepAttemptId: stepAttempt.id,
    });
    expect(got).toEqual(succeededAttempt);
  });

  test("rejects stale step attempt creation after a concurrent ownership change commits", async () => {
    const firstWorker = randomUUID();
    const secondWorker = randomUUID();
    const workflowRun = await backend.createWorkflowRun({
      workflowName: randomUUID(),
      version: null,
      idempotencyKey: null,
      config: {},
      context: null,
      input: null,
      availableAt: null,
      deadlineAt: null,
    });
    const claimed = await backend.claimWorkflowRun({
      workerId: firstWorker,
      leaseDurationMs: 100,
    });
    if (!claimed) {
      throw new Error("expected workflow run to be claimed");
    }

    const trx = await db.transaction();
    let committed = false;
    try {
      await trx
        .withSchema(DEFAULT_SCHEMA)
        .table("workflow_runs")
        .where("namespace_id", namespaceId)
        .where("id", workflowRun.id)
        .update({
          worker_id: secondWorker,
          updated_at: trx.fn.now(),
        });

      // commit 전에 거부되면 핸들러가 붙기 전이라 unhandled rejection이 되므로 생성 시점에 기대를 건다
      const createAttempt = expect(
        backend.createStepAttempt({
          workflowRunId: workflowRun.id,
          workerId: firstWorker,
          stepName: "during-reclaim",
          kind: "function",
          config: {},
          context: null,
        }),
      ).rejects.toThrow("Failed to create step attempt");

      await sleep(20);
      await trx.commit();
      committed = true;

      await createAttempt;
    } catch (error) {
      if (!committed) {
        await trx.rollback();
      }
      throw error;
    }

    const attempts = await backend.listStepAttempts({
      workflowRunId: workflowRun.id,
    });
    expect(attempts.data).toHaveLength(0);
  });
});

describe("BackendPostgres 큐와 스케줄 키", () => {
  const db = knex(KNEX_GLOBAL_CONFIG);
  const backends: BackendPostgres[] = [];

  async function createIsolatedBackend(namespaceId = randomUUID()) {
    const isolated = new BackendPostgres(KNEX_GLOBAL_CONFIG, {
      namespaceId,
      runMigrations: false,
    });
    await isolated.initialize();
    backends.push(isolated);
    return { backend: isolated, namespaceId };
  }

  function createRun(
    target: BackendPostgres,
    overrides: Partial<Parameters<BackendPostgres["createWorkflowRun"]>[0]> = {},
  ) {
    return target.createWorkflowRun({
      workflowName: randomUUID(),
      version: null,
      idempotencyKey: null,
      config: {},
      context: null,
      input: null,
      availableAt: null,
      deadlineAt: null,
      ...overrides,
    });
  }

  afterAll(async () => {
    await Promise.all(backends.map((item) => item.stop()));
    await db.destroy();
  });

  test("큐를 지정하지 않은 실행과 큐 열 없이 삽입된 기존 행은 default 큐로 저장된다", async () => {
    const { backend: isolated, namespaceId } = await createIsolatedBackend();
    const created = await createRun(isolated);
    expect(created.queue).toBe("default");

    // 구버전 코드처럼 queue 열을 지정하지 않고 삽입합니다.
    const legacyId = randomUUID();
    await db
      .withSchema(DEFAULT_SCHEMA)
      .table("workflow_runs")
      .insert({
        namespace_id: namespaceId,
        id: legacyId,
        workflow_name: "legacy",
        version: null,
        status: "pending",
        config: JSON.stringify({}),
        attempts: 0,
        available_at: db.fn.now(),
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
    const legacy = await isolated.getWorkflowRun({ workflowRunId: legacyId });
    expect(legacy?.queue).toBe("default");

    expect(
      await isolated.claimWorkflowRun({
        workerId: randomUUID(),
        leaseDurationMs: 1000,
        queue: "ai",
      }),
    ).toBeNull();
    // queue를 생략한 기존 호출자는 default 큐만 가져갑니다.
    const claimedIds = [
      (await isolated.claimWorkflowRun({ workerId: randomUUID(), leaseDurationMs: 1000 }))?.id,
      (await isolated.claimWorkflowRun({ workerId: randomUUID(), leaseDurationMs: 1000 }))?.id,
    ];
    expect(claimedIds.toSorted()).toEqual([created.id, legacyId].toSorted());
  });

  test("워커는 담당 큐의 실행만 가져간다", async () => {
    const { backend: isolated } = await createIsolatedBackend();
    const aiRun = await createRun(isolated, { queue: "ai" });
    const defaultRun = await createRun(isolated);

    const fromNotification = await isolated.claimWorkflowRun({
      workerId: randomUUID(),
      leaseDurationMs: 1000,
      queue: "notification",
    });
    expect(fromNotification).toBeNull();

    const fromAi = await isolated.claimWorkflowRun({
      workerId: randomUUID(),
      leaseDurationMs: 1000,
      queue: "ai",
    });
    expect(fromAi?.id).toBe(aiRun.id);
    expect(
      await isolated.claimWorkflowRun({
        workerId: randomUUID(),
        leaseDurationMs: 1000,
        queue: "ai",
      }),
    ).toBeNull();

    const fromDefault = await isolated.claimWorkflowRun({
      workerId: randomUUID(),
      leaseDurationMs: 1000,
      queue: "default",
    });
    expect(fromDefault?.id).toBe(defaultRun.id);
  });

  test("등록된 (이름, 버전) 쌍과 정확히 일치하는 실행만 가져간다", async () => {
    const { backend: isolated } = await createIsolatedBackend();
    const a = `a-${randomUUID()}`;
    const b = `b-${randomUUID()}`;
    const unversioned = `u-${randomUUID()}`;
    const absent = `absent-${randomUUID()}`;
    const matchA = await createRun(isolated, { workflowName: a, version: "v1" });
    const matchB = await createRun(isolated, { workflowName: b, version: "v2" });
    const matchUnversioned = await createRun(isolated, {
      workflowName: unversioned,
      version: null,
    });
    // 이름과 버전을 따로 비교하면 일치하는 교차 조합입니다.
    await createRun(isolated, { workflowName: a, version: "v2" });
    await createRun(isolated, { workflowName: b, version: "v1" });
    // 버전 없는 등록은 빈 문자열 버전이나 다른 버전과 구분됩니다.
    await createRun(isolated, { workflowName: unversioned, version: "" });
    await createRun(isolated, { workflowName: unversioned, version: "v1" });
    await createRun(isolated, { workflowName: absent, version: null });

    const workflows = [
      { name: a, version: "v1" },
      { name: b, version: "v2" },
      { name: unversioned, version: null },
    ] as const;
    const claimed: string[] = [];
    for (let i = 0; i < 5; i++) {
      const run = await isolated.claimWorkflowRun({
        workerId: randomUUID(),
        leaseDurationMs: 1000,
        workflows,
      });
      if (run) {
        claimed.push(run.id);
      }
    }
    expect(claimed.toSorted()).toEqual([matchA.id, matchB.id, matchUnversioned.id].toSorted());

    // 빈 배열은 아무것도 가져가지 않습니다.
    expect(
      await isolated.claimWorkflowRun({
        workerId: randomUUID(),
        leaseDurationMs: 1000,
        workflows: [],
      }),
    ).toBeNull();
    // workflows를 생략한 직접 호출자는 제한 없이 가져갑니다.
    expect(
      await isolated.claimWorkflowRun({ workerId: randomUUID(), leaseDurationMs: 1000 }),
    ).not.toBeNull();
  });

  test("같은 큐를 동시에 가져가는 여러 워커는 lease 기간 내 같은 행을 중복으로 가져가지 않는다", async () => {
    const { backend: isolated } = await createIsolatedBackend();
    const runCount = 10;
    for (let i = 0; i < runCount; i++) {
      await createRun(isolated, { queue: "ai" });
    }
    // 다른 큐의 행이 섞여 있어도 결과에 포함되지 않아야 합니다.
    await createRun(isolated, { queue: "default" });

    const results = await Promise.all(
      Array.from({ length: runCount * 2 }, () =>
        isolated.claimWorkflowRun({ workerId: randomUUID(), leaseDurationMs: 60_000, queue: "ai" }),
      ),
    );
    const claimed = results.filter((run) => run !== null);
    expect(claimed).toHaveLength(runCount);
    expect(new Set(claimed.map((run) => run.id)).size).toBe(runCount);
    expect(claimed.every((run) => run.queue === "ai")).toBe(true);
  });

  test("재시도, sleep 복귀, lease 만료 재획득 후에도 최초 큐를 유지한다", async () => {
    const { backend: isolated } = await createIsolatedBackend();
    const created = await createRun(isolated, { queue: "ai" });
    const claimAi = (leaseDurationMs = 1000) =>
      isolated.claimWorkflowRun({ workerId: randomUUID(), leaseDurationMs, queue: "ai" });
    const claimDefault = () =>
      isolated.claimWorkflowRun({ workerId: randomUUID(), leaseDurationMs: 1000 });

    const first = await claimAi();
    if (!first?.workerId) {
      throw new Error("expected workflow run to be claimed");
    }
    const retried = await isolated.failWorkflowRun({
      workflowRunId: created.id,
      workerId: first.workerId,
      error: { message: "retry" },
      customDelayMs: 1,
    });
    expect(retried.status).toBe("pending");
    expect(retried.queue).toBe("ai");
    await sleep(10);
    expect(await claimDefault()).toBeNull();

    const second = await claimAi();
    expect(second?.id).toBe(created.id);
    if (!second?.workerId) {
      throw new Error("expected retried workflow run to be claimed");
    }
    const slept = await isolated.sleepWorkflowRun({
      workflowRunId: created.id,
      workerId: second.workerId,
      availableAt: new Date(Date.now() + 5),
    });
    expect(slept.queue).toBe("ai");
    await sleep(20);
    expect(await claimDefault()).toBeNull();

    const third = await claimAi(5);
    expect(third?.id).toBe(created.id);
    await sleep(20);
    expect(await claimDefault()).toBeNull();
    const reclaimed = await claimAi();
    expect(reclaimed?.id).toBe(created.id);
    expect(reclaimed?.queue).toBe("ai");
    expect(reclaimed?.workerId).not.toBe(third?.workerId);
  });

  test("마감 시각 정리는 claim한 큐의 실행에만 적용된다", async () => {
    const { backend: isolated } = await createIsolatedBackend();
    const expired = await createRun(isolated, {
      queue: "ai",
      deadlineAt: new Date(Date.now() + 5),
    });
    await sleep(20);

    expect(
      await isolated.claimWorkflowRun({ workerId: randomUUID(), leaseDurationMs: 1000 }),
    ).toBeNull();
    expect((await isolated.getWorkflowRun({ workflowRunId: expired.id }))?.status).toBe("pending");

    expect(
      await isolated.claimWorkflowRun({
        workerId: randomUUID(),
        leaseDurationMs: 1000,
        queue: "ai",
      }),
    ).toBeNull();
    const swept = await isolated.getWorkflowRun({ workflowRunId: expired.id });
    expect(swept?.status).toBe("failed");
    expect(swept?.queue).toBe("ai");
  });

  test("큐로 필터링한 목록도 페이지네이션된다", async () => {
    const { backend: isolated } = await createIsolatedBackend();
    const aiRuns = [];
    for (let i = 0; i < 3; i++) {
      aiRuns.push(await createRun(isolated, { queue: "ai" }));
      await createRun(isolated);
      await sleep(2);
    }

    const page1 = await isolated.listWorkflowRuns({ queue: "ai", limit: 2 });
    expect(page1.data.map((run) => run.id)).toEqual([aiRuns[0]?.id, aiRuns[1]?.id]);
    expect(page1.pagination.next).not.toBeNull();
    const page2 = await isolated.listWorkflowRuns({
      queue: "ai",
      limit: 2,
      after: page1.pagination.next ?? undefined,
    });
    expect(page2.data.map((run) => run.id)).toEqual([aiRuns[2]?.id]);
    expect(page2.pagination.next).toBeNull();

    const all = await isolated.listWorkflowRuns({});
    expect(all.data).toHaveLength(6);
  });

  test("같은 스케줄 키를 동시에 등록하면 한 행만 생성되고 모두 같은 행을 받는다", async () => {
    const { backend: isolated, namespaceId } = await createIsolatedBackend();
    // 서로 다른 프로세스의 스케줄러를 흉내 내기 위해 같은 namespace의 backend를 여러 개 사용합니다.
    const peers = await Promise.all(
      Array.from({ length: 3 }, () => createIsolatedBackend(namespaceId)),
    );
    const scheduleKey = JSON.stringify(["reminder", "every-minute", new Date().toISOString()]);

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        createRun(i % 4 === 0 ? isolated : (peers[i % 3]?.backend ?? isolated), {
          workflowName: "reminder",
          queue: "default",
          scheduleKey,
        }),
      ),
    );
    expect(new Set(results.map((run) => run.id)).size).toBe(1);
    // schedule_key는 DB 내부 값이라 WorkflowRun으로 노출하지 않습니다.
    expect(results[0]).not.toHaveProperty("scheduleKey");

    const rows = await db
      .withSchema(DEFAULT_SCHEMA)
      .table("workflow_runs")
      .where("namespace_id", namespaceId)
      .where("schedule_key", scheduleKey)
      .count<{ count: string }[]>("* as count");
    expect(Number(rows[0]?.count)).toBe(1);

    // 다른 namespace는 같은 키를 써도 독립적으로 생성합니다.
    const { backend: other } = await createIsolatedBackend();
    const otherRun = await createRun(other, { workflowName: "reminder", scheduleKey });
    expect(otherRun.id).not.toBe(results[0]?.id);

    // 스케줄 키 없는 수동 실행은 중복을 막지 않습니다.
    const manual1 = await createRun(isolated, { workflowName: "reminder" });
    const manual2 = await createRun(isolated, { workflowName: "reminder" });
    expect(manual1.id).not.toBe(manual2.id);
  });

  test("사용자 postProcessResponse가 키를 camelize해도 스케줄 키는 노출하지 않고 사용자 JSON과 후처리 결과는 유지한다", async () => {
    const namespaceId = randomUUID();
    const seenRawKeys = new Set<string>();
    // 사용자가 흔히 쓰는 최상위 키 camelize 후처리기를 흉내 내고, 후처리 흔적을 남깁니다.
    type QueryRow = { [column: string]: JsonValue | Date | undefined };
    // 행 배열, 단일 행(first), 갱신 건수(number)를 모두 받을 수 있습니다.
    type QueryResult = QueryRow[] | QueryRow | number;
    const camelizeTopLevel = (row: QueryRow): QueryRow =>
      Object.fromEntries([
        ...Object.entries(row).map(([key, item]) => {
          seenRawKeys.add(key);
          return [camelize(key, true), item] as const;
        }),
        ["customProcessed", true] as const,
      ]);
    const postProcessResponse = vi.fn((result: QueryResult): QueryResult => {
      if (Array.isArray(result)) {
        return result.map(camelizeTopLevel);
      }
      if (result instanceof Object) {
        return camelizeTopLevel(result);
      }
      return result;
    });
    const custom = new BackendPostgres(
      { ...KNEX_GLOBAL_CONFIG, postProcessResponse },
      { namespaceId, runMigrations: false },
    );
    await custom.initialize();
    backends.push(custom);

    const scheduleKey = JSON.stringify(["custom-processor", randomUUID()]);
    // 사용자 JSON 안의 같은 이름 키는 내부 열이 아니므로 그대로 남아야 합니다.
    const input = {
      schedule_key: "input-value",
      scheduleKey: "input-camel",
      nested: { snake_case: 1 },
    };
    const config = { schedule_key: "config-value", scheduleKey: "config-camel" };
    const workflowName = randomUUID();
    const created = await createRun(custom, { workflowName, scheduleKey, input, config });
    // 같은 키로 다시 만들면 충돌 후 기존 행을 조회하는 경로를 탑니다.
    const duplicated = await createRun(custom, { workflowName, scheduleKey, input, config });
    expect(duplicated.id).toBe(created.id);

    const fetched = await custom.getWorkflowRun({ workflowRunId: created.id });
    const listed = await custom.listWorkflowRuns({});
    const claimed = await custom.claimWorkflowRun({
      workerId: randomUUID(),
      leaseDurationMs: 1000,
    });
    const completed = await custom.completeWorkflowRun({
      workflowRunId: created.id,
      workerId: claimed?.workerId ?? "",
      output: { schedule_key: "output-value", scheduleKey: "output-camel" },
    });
    expect(claimed?.id).toBe(created.id);
    expect(listed.data.map((run) => run.id)).toEqual([created.id]);

    // 사용자 후처리기는 내부 열이 포함된 원본 행을 그대로 받습니다.
    expect(postProcessResponse).toHaveBeenCalled();
    expect(seenRawKeys.has("schedule_key")).toBe(true);

    const runs = [created, duplicated, fetched, ...listed.data, claimed, completed];
    for (const run of runs) {
      expect(run).not.toBeNull();
      expect(run).not.toHaveProperty("scheduleKey");
      expect(run).not.toHaveProperty("schedule_key");
      // 사용자 후처리기가 추가한 값은 유지합니다.
      expect(run).toHaveProperty("customProcessed", true);
      expect(run?.input).toEqual(input);
      expect(run?.config).toEqual(config);
    }
    expect(completed.output).toEqual({ schedule_key: "output-value", scheduleKey: "output-camel" });
  });

  test("빈 큐 이름과 빈 스케줄 키는 거부한다", async () => {
    const { backend: isolated } = await createIsolatedBackend();
    await expect(createRun(isolated, { queue: "" })).rejects.toThrow("Invalid workflow queue name");
    await expect(createRun(isolated, { scheduleKey: "" })).rejects.toThrow("scheduleKey");
    await expect(
      isolated.claimWorkflowRun({ workerId: randomUUID(), leaseDurationMs: 1000, queue: "" }),
    ).rejects.toThrow("Invalid workflow queue name");
  });

  test("여러 Worker가 같은 backend에 동시에 subscribe해도 pubsub 연결은 하나만 만든다", async () => {
    const createSpy = vi.spyOn(PostgresPubSub, "create");
    try {
      const { backend: isolated } = await createIsolatedBackend();
      const received: number[] = [];
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          isolated.subscribe((result) => {
            if (result.ok) {
              received.push(i);
            }
          }),
        ),
      );
      expect(createSpy).toHaveBeenCalledTimes(1);

      await isolated.publish();
      await vi.waitFor(() => {
        expect(received.toSorted()).toEqual([0, 1, 2, 3, 4]);
      });
    } finally {
      createSpy.mockRestore();
    }
  });

  test("pubsub 연결 중에 stop되면 subscribe는 오류 없이 끝나고 연결은 정리된다", async () => {
    const originalCreate = PostgresPubSub.create.bind(PostgresPubSub);
    let releaseCreate: () => void = () => {};
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const created: PostgresPubSub[] = [];
    const createSpy = vi.spyOn(PostgresPubSub, "create").mockImplementation(async (instance) => {
      await createGate;
      const pubsub = await originalCreate(instance);
      created.push(pubsub);
      return pubsub;
    });
    try {
      const { backend: isolated } = await createIsolatedBackend();
      const subscribing = isolated.subscribe(() => {});
      const stopping = isolated.stop();
      releaseCreate();

      // 취소된 구독은 영구 구독(undefined)과 구분되도록 아무 일도 하지 않는 해제 함수를 돌려줍니다.
      await expect(subscribing).resolves.toBeTypeOf("function");
      await stopping;
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(created).toHaveLength(1);
      expect(created[0]?.destroyed).toBe(true);
    } finally {
      releaseCreate();
      createSpy.mockRestore();
    }
  });
});
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
