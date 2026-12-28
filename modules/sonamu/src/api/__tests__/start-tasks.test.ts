import { BackendPostgres } from "@sonamu-kit/tasks";
import { type Knex } from "knex";
import { createTask } from "node-cron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  startProcessFromBuiltProject,
  startProcessFromSourceProject,
} from "../../__tests__/helpers/process-entry";
import { getCacheManagerRef, setCacheManagerRef } from "../../cache/decorator";
import { DB } from "../../database/db";
import { type WorkflowMetadata } from "../../tasks/decorator";
import { type WorkflowRuntimeConfigInput } from "../../tasks/runtime-options";
import { WorkflowManager } from "../../tasks/workflow-manager";
import { type SonamuConfig } from "../config";
import { Sonamu } from "../sonamu";

// startTasks()가 실제 DB와 worker를 띄우지 않도록 WorkflowManager 대신 쓰는 가짜 manager
function createFakeWorkflows() {
  const calls: string[] = [];
  const fake = {
    calls,
    runtimeOptions: {
      worker: { enabled: true, queues: ["default"] },
      scheduler: { enabled: true },
    },
    configure: vi.fn(() => {
      calls.push("configure");
    }),
    start: vi.fn(async () => {
      calls.push("start");
    }),
    rollbackFailedStart: vi.fn(async () => {
      calls.push("rollbackFailedStart");
      return true;
    }),
    destroy: vi.fn(async () => {
      calls.push("destroy");
    }),
  };
  return fake;
}

type FakeWorkflows = ReturnType<typeof createFakeWorkflows>;

// DB 없이 실제 WorkflowManager를 시작하기 위한 backend, 처음 초기화만 실패합니다.
class FailingOnceBackend extends BackendPostgres {
  readonly events: string[] = [];
  #failures = 1;

  constructor() {
    super({}, { runMigrations: false, usePubSub: false });
  }

  override async initialize() {
    this.events.push("backend.initialize");
    if (this.#failures-- > 0) {
      throw new Error("backend 초기화 실패");
    }
  }

  override async stop() {
    this.events.push("backend.stop");
  }

  override async subscribe() {}

  override async claimWorkflowRun() {
    return null;
  }
}

function makeConfig(tasks: WorkflowRuntimeConfigInput): SonamuConfig {
  return {
    projectName: "start-tasks-test",
    api: { dir: "api", route: { prefix: "/api" } },
    database: {},
    i18n: { defaultLocale: "ko", supportedLocales: ["ko"] },
    sync: { targets: [] },
    logging: false,
    server: {
      apiConfig: {
        contextProvider: (context) => context,
        guardHandler: () => {},
      },
    },
    tasks: { ...tasks, contextProvider: (context) => context },
  };
}

function signalListenerCounts() {
  return {
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
  };
}

describe("Sonamu.startTasks() 실패 시 자원 정리", () => {
  const originalInitialized = Sonamu.isInitialized;
  const originalConfig = Sonamu["configValue"];
  const originalWorkflows = Sonamu["workflowsValue"];
  const originalCache = Sonamu["cacheValue"];
  const originalCacheRef = getCacheManagerRef();
  const originalWebSocket = Sonamu["websocketRuntimeValue"];
  const originalWatcher = Sonamu["watcher"];
  const originalRemoveSignalHandlers = Sonamu["removeTaskSignalHandlers"];

  let workflows: FakeWorkflows;
  let baseline: ReturnType<typeof signalListenerCounts>;
  // 테스트가 만든 DB 설정과 풀을 테스트마다 되돌린다.
  let restoreDBState: () => Promise<void>;

  // 이번 호출에서 초기화하는 경우를 흉내 낸다. 실제 init()은 DB 설정과 자동 로딩을 수행한다.
  function mockInit(config: SonamuConfig, failure?: Error) {
    return vi.spyOn(Sonamu, "init").mockImplementation(async () => {
      Sonamu.config = config;
      Reflect.set(Sonamu, "workflowsValue", workflows);
      if (failure) {
        throw failure;
      }
      Sonamu.isInitialized = true;
    });
  }

  // 이미 다른 경로(서버, 직접 init())로 초기화된 앱을 흉내 낸다.
  function markInitialized(config: SonamuConfig) {
    Sonamu.isInitialized = true;
    Sonamu.config = config;
    Reflect.set(Sonamu, "workflowsValue", workflows);
  }

  beforeEach(() => {
    vi.stubEnv("SONAMU_WORKER_ENABLED", "");
    vi.stubEnv("SONAMU_WORKER_QUEUES", "");
    vi.stubEnv("SONAMU_SCHEDULER_ENABLED", "");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    Sonamu.isInitialized = false;
    Reflect.set(Sonamu, "configValue", null);
    Reflect.set(Sonamu, "removeTaskSignalHandlers", null);
    workflows = createFakeWorkflows();
    Reflect.set(Sonamu, "workflowsValue", null);
    baseline = signalListenerCounts();
    restoreDBState = DB.captureRollback();
  });

  afterEach(async () => {
    await restoreDBState();
    // 테스트가 남긴 시그널 리스너가 다른 테스트에 새지 않게 한다.
    Sonamu["removeTaskSignalHandlers"]?.();
    Reflect.set(Sonamu, "removeTaskSignalHandlers", originalRemoveSignalHandlers);
    Sonamu.isInitialized = originalInitialized;
    Reflect.set(Sonamu, "configValue", originalConfig);
    Reflect.set(Sonamu, "workflowsValue", originalWorkflows);
    Reflect.set(Sonamu, "cacheValue", originalCache);
    setCacheManagerRef(originalCacheRef);
    Reflect.set(Sonamu, "websocketRuntimeValue", originalWebSocket);
    Reflect.set(Sonamu, "watcher", originalWatcher);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe("이번 호출에서 초기화한 경우", () => {
    it.each([
      [undefined, "dist", "production"],
      ["staging", "dist", "staging"],
      [undefined, "src", "development"],
    ] as const)(
      "NODE_ENV=%s이고 프로젝트의 %s에서 시작하면 초기화 전에 서버와 같은 환경(%s)을 선택한다",
      async (nodeEnv, entry, expected) => {
        vi.stubEnv("PNPM_SCRIPT_SRC_DIR", import.meta.dirname);
        vi.stubEnv("NODE_ENV", nodeEnv);
        vi.spyOn(Sonamu, "init").mockImplementation(async () => {
          expect(process.env.NODE_ENV).toBe(expected);
          markInitialized(makeConfig({}));
        });
        const restoreProcessEntry = await (entry === "src"
          ? startProcessFromSourceProject()
          : startProcessFromBuiltProject());

        try {
          await Sonamu.startTasks({ handleSignals: false });
        } finally {
          await restoreProcessEntry();
        }
      },
    );

    it("역할이 모두 꺼져 있으면 초기화 자원을 정리하고 미초기화 상태로 되돌려 다시 시작할 수 있다", async () => {
      const init = mockInit(
        makeConfig({ worker: { enabled: false }, scheduler: { enabled: false } }),
      );

      await expect(Sonamu.startTasks()).rejects.toThrow(/both worker and scheduler are disabled/);
      expect(workflows.destroy).toHaveBeenCalledTimes(1);
      expect(workflows.start).not.toHaveBeenCalled();
      expect(Sonamu.isInitialized).toBe(false);
      expect(Sonamu["workflowsValue"]).toBeNull();
      expect(signalListenerCounts()).toEqual(baseline);

      // 설정을 고친 뒤 다시 호출하면 새로 초기화해 시작한다.
      init.mockRestore();
      workflows = createFakeWorkflows();
      const retryInit = mockInit(makeConfig({}));
      await Sonamu.startTasks({ handleSignals: false });
      expect(retryInit).toHaveBeenCalledTimes(1);
      expect(workflows.calls).toEqual(["configure", "start"]);
      expect(Sonamu.isInitialized).toBe(true);
    });

    it("init() 도중 실패하면 그때까지 만든 자원을 정리하고 원래 오류를 그대로 던진다", async () => {
      const failure = new Error("init 실패");
      mockInit(makeConfig({}), failure);

      await expect(Sonamu.startTasks()).rejects.toBe(failure);
      expect(workflows.destroy).toHaveBeenCalledTimes(1);
      expect(workflows.configure).not.toHaveBeenCalled();
      expect(Sonamu.isInitialized).toBe(false);
      expect(Sonamu["workflowsValue"]).toBeNull();
    });

    it("잘못된 큐 환경변수로 실패해도 초기화 자원을 정리한다", async () => {
      vi.stubEnv("SONAMU_WORKER_QUEUES", "default,,ai");
      mockInit(makeConfig({}));

      await expect(Sonamu.startTasks()).rejects.toThrow(/empty queue name/);
      expect(workflows.destroy).toHaveBeenCalledTimes(1);
      expect(workflows.configure).not.toHaveBeenCalled();
      expect(Sonamu.isInitialized).toBe(false);
      expect(signalListenerCounts()).toEqual(baseline);
    });

    it("DB 복원에 실패해도 나머지 자원을 정리하고 원래 시작 오류를 던진다", async () => {
      const failure = new Error("스케줄 등록 실패");
      mockInit(makeConfig({}));
      workflows.start.mockRejectedValueOnce(failure);
      await Sonamu["initializeCache"](undefined, true);
      const disconnect = vi.spyOn(Sonamu.cache, "disconnect");
      const shutdown = vi.fn(async () => {});
      const close = vi.fn(async () => {});
      Reflect.set(Sonamu, "websocketRuntimeValue", { shutdown });
      Reflect.set(Sonamu, "watcher", { close });
      const restore = vi.fn().mockRejectedValue(new AggregateError([], "DB 정리 실패"));
      vi.spyOn(DB, "captureRollback").mockReturnValue(restore);

      await expect(Sonamu.startTasks()).rejects.toBe(failure);
      expect(workflows.destroy).toHaveBeenCalledBefore(restore);
      expect(restore).toHaveBeenCalledBefore(shutdown);
      expect(shutdown).toHaveBeenCalledBefore(disconnect);
      expect(close).toHaveBeenCalledTimes(1);
      expect(Sonamu.isInitialized).toBe(false);
      expect(console.error).toHaveBeenCalled();
    });

    it("기동 실패 후 종료한 캐시를 앱과 데코레이터가 다시 사용하지 않는다", async () => {
      mockInit(makeConfig({ worker: { enabled: false }, scheduler: { enabled: false } }));
      await Sonamu["initializeCache"](undefined, true);
      const cache = Sonamu.cache;
      expect(getCacheManagerRef()).toBe(cache);
      const disconnect = vi.spyOn(cache, "disconnect");

      await expect(Sonamu.startTasks()).rejects.toThrow(/both worker and scheduler are disabled/);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(() => Sonamu.cache).toThrow(/Cache has not been initialized/);
      expect(getCacheManagerRef()).toBeNull();
    });

    it("캐시 종료가 동기적으로 실패해도 참조를 비우고 감시기를 닫는다", async () => {
      const failure = new Error("기동 실패");
      mockInit(makeConfig({}), failure);
      await Sonamu["initializeCache"](undefined, true);
      const cache = Sonamu.cache;
      vi.spyOn(cache, "disconnect").mockImplementationOnce(() => {
        throw new Error("캐시 종료 실패");
      });
      const close = vi.fn(async () => {});
      Reflect.set(Sonamu, "watcher", { close });

      await expect(Sonamu.startTasks()).rejects.toBe(failure);
      await cache.disconnect();
      expect(close).toHaveBeenCalledTimes(1);
      expect(() => Sonamu.cache).toThrow(/Cache has not been initialized/);
      expect(getCacheManagerRef()).toBeNull();
    });

    it("init() 전에 직접 설정한 DB 설정과 연결 풀은 초기화 실패 뒤에도 닫지 않고 복원한다", async () => {
      const callerConfig = DB.generateDBConfig({}, "start-tasks-caller");
      DB.setConfig(callerConfig);
      const callerPool = DB.getDB("w");
      const callerPoolDestroy = vi.spyOn(callerPool, "destroy");

      const failure = new Error("init 실패");
      let initPool: Knex | undefined;
      vi.spyOn(Sonamu, "init").mockImplementation(async () => {
        // 실제 init()처럼 DB 설정을 덮어쓰고 새 풀을 연 뒤 실패한다.
        DB.setConfig(DB.generateDBConfig({}, "start-tasks-init"));
        initPool = DB.getDB("fixture");
        vi.spyOn(initPool, "destroy");
        Reflect.set(Sonamu, "workflowsValue", workflows);
        throw failure;
      });

      await expect(Sonamu.startTasks()).rejects.toBe(failure);
      expect(callerPoolDestroy).not.toHaveBeenCalled();
      expect(DB.getDB("w")).toBe(callerPool);
      expect(DB.getDBConfig("fixture")).toBe(callerConfig.fixture);
      expect(initPool?.destroy).toHaveBeenCalledTimes(1);
      expect(workflows.destroy).toHaveBeenCalledTimes(1);
      expect(Sonamu.isInitialized).toBe(false);
    });

    it("init()이 DB를 건드리기 전에 실패해도 직접 설정한 DB를 그대로 둔다", async () => {
      const callerConfig = DB.generateDBConfig({}, "start-tasks-caller");
      DB.setConfig(callerConfig);
      const callerPool = DB.getDB("w");
      const callerPoolDestroy = vi.spyOn(callerPool, "destroy");
      const failure = new Error("설정 로딩 실패");
      vi.spyOn(Sonamu, "init").mockRejectedValue(failure);

      await expect(Sonamu.startTasks()).rejects.toBe(failure);
      expect(callerPoolDestroy).not.toHaveBeenCalled();
      expect(DB.getDB("w")).toBe(callerPool);
      expect(DB.getDBConfig("fixture")).toBe(callerConfig.fixture);
      expect(Sonamu.isInitialized).toBe(false);
    });
  });

  describe("이미 초기화된 앱인 경우", () => {
    it("manager가 이미 시작되어 configure()가 실패하면 앱과 기존 시그널 리스너를 건드리지 않는다", async () => {
      const failure = new Error("WorkflowManager.configure() must be called before start()");
      markInitialized(makeConfig({}));
      workflows.configure.mockImplementationOnce(() => {
        throw failure;
      });
      const existingRemove = vi.fn();
      Reflect.set(Sonamu, "removeTaskSignalHandlers", existingRemove);
      const destroy = vi.spyOn(Sonamu, "destroy");

      await expect(Sonamu.startTasks()).rejects.toBe(failure);
      expect(destroy).not.toHaveBeenCalled();
      expect(existingRemove).not.toHaveBeenCalled();
      expect(Sonamu["removeTaskSignalHandlers"]).toBe(existingRemove);
      expect(workflows.calls).toEqual([]);
      expect(Sonamu.isInitialized).toBe(true);
      expect(Sonamu["workflowsValue"]).toBe(workflows);
      // 기존 제거 함수가 실제 리스너가 아니므로 afterEach에서 호출되지 않게 비운다.
      Reflect.set(Sonamu, "removeTaskSignalHandlers", null);
    });

    it("start()가 실패하면 이번 호출이 띄운 cron과 worker, 시그널 리스너만 정리하고 backend는 닫지 않는다", async () => {
      const failure = new Error("worker 시작 실패");
      markInitialized(makeConfig({}));
      await Sonamu["initializeCache"](undefined, true);
      const cache = Sonamu.cache;
      const disconnect = vi.spyOn(cache, "disconnect");
      workflows.start.mockImplementationOnce(async () => {
        workflows.calls.push("start");
        // 시작 도중에는 이번 호출이 등록한 시그널 리스너가 붙어 있어야 한다.
        expect(signalListenerCounts()).toEqual({
          SIGINT: baseline.SIGINT + 1,
          SIGTERM: baseline.SIGTERM + 1,
        });
        throw failure;
      });
      const destroy = vi.spyOn(Sonamu, "destroy");

      await expect(Sonamu.startTasks()).rejects.toBe(failure);
      expect(destroy).not.toHaveBeenCalled();
      expect(workflows.calls).toEqual(["configure", "start", "rollbackFailedStart"]);
      expect(workflows.destroy).not.toHaveBeenCalled();
      expect(disconnect).not.toHaveBeenCalled();
      expect(Sonamu.cache).toBe(cache);
      expect(getCacheManagerRef()).toBe(cache);
      await cache.disconnect();
      expect(signalListenerCounts()).toEqual(baseline);
      expect(Sonamu["removeTaskSignalHandlers"]).toBeNull();
      expect(Sonamu.isInitialized).toBe(true);
      expect(Sonamu["workflowsValue"]).toBe(workflows);
    });

    it("start()가 실패해도 이번 호출 전부터 있던 시그널 리스너는 유지한다", async () => {
      const failure = new Error("worker 시작 실패");
      markInitialized(makeConfig({}));
      workflows.start.mockRejectedValueOnce(failure);
      const existingRemove = vi.fn();
      Reflect.set(Sonamu, "removeTaskSignalHandlers", existingRemove);

      await expect(Sonamu.startTasks()).rejects.toBe(failure);
      expect(existingRemove).not.toHaveBeenCalled();
      expect(Sonamu["removeTaskSignalHandlers"]).toBe(existingRemove);
      expect(signalListenerCounts()).toEqual(baseline);
      Reflect.set(Sonamu, "removeTaskSignalHandlers", null);
    });

    it("manager 정리가 실패해도 원래 시작 오류를 던진다", async () => {
      const failure = new Error("worker 시작 실패");
      markInitialized(makeConfig({}));
      workflows.start.mockRejectedValueOnce(failure);
      workflows.rollbackFailedStart.mockRejectedValueOnce(new Error("cron 정지 실패"));

      await expect(Sonamu.startTasks({ handleSignals: false })).rejects.toBe(failure);
      expect(workflows.rollbackFailedStart).toHaveBeenCalledTimes(1);
      expect(workflows.destroy).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalled();
    });

    it("실제 manager의 시작이 실패하면 정의와 backend를 유지한 채 되돌려 다시 호출할 수 있다", async () => {
      const backend = new FailingOnceBackend();
      const crons: ReturnType<typeof createTask>[] = [];
      const manager = new WorkflowManager({}, false, undefined, {
        backend,
        scheduleCron: (expression, callback) => {
          const task = createTask(expression, callback);
          crons.push(task);
          return task;
        },
      });
      const workflow: WorkflowMetadata = {
        type: "workflow",
        id: "wf-1",
        name: "remind",
        version: null,
        queue: "default",
        schema: undefined,
        schedules: [{ name: "remind-yearly", expression: "0 0 1 1 *", input: undefined }],
        fn: async () => {},
      };
      markInitialized(makeConfig({}));
      Reflect.set(Sonamu, "workflowsValue", manager);
      try {
        await manager.synchronize(new Map([["a.workflow.ts", [workflow]]]));

        await expect(Sonamu.startTasks({ handleSignals: false })).rejects.toThrow(
          "backend 초기화 실패",
        );
        expect(Sonamu.isInitialized).toBe(true);
        expect(Sonamu["workflowsValue"]).toBe(manager);
        expect(manager.activeWorkerQueues).toEqual([]);

        await Sonamu.startTasks({ handleSignals: false });
        expect(manager.activeWorkerQueues).toEqual(["default"]);
        expect(manager.isSchedulerActive).toBe(true);
        expect(crons).toHaveLength(1);
        expect(manager.workflowDefinitions.map((wf) => wf.id)).toEqual(["wf-1"]);
        expect(backend.events).toEqual(["backend.initialize", "backend.initialize"]);
      } finally {
        await manager.destroy();
      }
    });
  });

  it("앞선 호출이 진행 중이면 두 번째 호출은 아무것도 정리하지 않고 거부한다", async () => {
    let releaseInit: () => void = () => {};
    const config = makeConfig({});
    vi.spyOn(Sonamu, "init").mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseInit = resolve;
      });
      Sonamu.config = config;
      Reflect.set(Sonamu, "workflowsValue", workflows);
      Sonamu.isInitialized = true;
    });
    const destroy = vi.spyOn(Sonamu, "destroy");

    const first = Sonamu.startTasks({ handleSignals: false });
    await expect(Sonamu.startTasks()).rejects.toThrow(/already in progress/);
    expect(destroy).not.toHaveBeenCalled();

    releaseInit();
    await first;
    expect(workflows.calls).toEqual(["configure", "start"]);
    expect(destroy).not.toHaveBeenCalled();
    expect(Sonamu.isInitialized).toBe(true);

    // 앞선 호출이 끝나면 진행 중 표시가 풀려 다음 호출은 manager 상태에 따라 처리된다.
    workflows.configure.mockImplementationOnce(() => {
      throw new Error("already started");
    });
    await expect(Sonamu.startTasks({ handleSignals: false })).rejects.toThrow(/already started/);
  });

  it("성공하면 시그널 리스너를 한 번 등록하고 destroy 없이 끝난다", async () => {
    markInitialized(makeConfig({}));
    const destroy = vi.spyOn(Sonamu, "destroy");

    await Sonamu.startTasks();
    expect(destroy).not.toHaveBeenCalled();
    expect(signalListenerCounts()).toEqual({
      SIGINT: baseline.SIGINT + 1,
      SIGTERM: baseline.SIGTERM + 1,
    });
  });
});
