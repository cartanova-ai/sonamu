import assert from "assert";

import { getLogger } from "@logtape/logtape";
import { type Logger } from "@logtape/logtape";
import { BackendPostgres, OpenWorkflow } from "@sonamu-kit/tasks";
import { type Worker } from "@sonamu-kit/tasks";
import { serializeRetryPolicy } from "@sonamu-kit/tasks/internal";
import {
  type RunnableWorkflow,
  type SchemaInput,
  type SchemaOutput,
  type StandardSchemaV1,
  type StepApi,
  type WorkflowRunHandle,
  type WorkflowSpec,
} from "@sonamu-kit/tasks/internal";
import { type Knex } from "knex";
import { schedule as cronSchedule, validate as validateCronExpression } from "node-cron";
import { type ScheduledTask, type TaskContext } from "node-cron";
import { type ZodObject } from "zod";

import { type Context } from "../api/context";
import { Sonamu } from "../api/sonamu";
import { convertDomainToCategory } from "../logger/category";
import { Naite } from "../naite/naite";
import { createMockSSEFactory } from "../stream/sse";
import { type Executable } from "../types/types";
import { isFunctionValue } from "../utils/runtime-value";
import { type WorkflowMetadata } from "./decorator";
import {
  createWorkflowScheduleKey,
  DEFAULT_WORKFLOW_QUEUE,
  hasWorkflowQueue,
  type ResolvedWorkflowRuntimeOptions,
} from "./runtime-options";
import { StepWrapper } from "./step-wrapper";

const logger = getLogger(["sonamu", "internal", "workflow"]);

export interface WorkflowOptions {
  // worker에서 동시 실행할 태스크 수, 기본은 1
  concurrency?: number;

  // worker에서 사용할 pub/sub 여부, 기본은 true
  usePubSub?: boolean;

  // pub/sub으로 태스크를 수신했을 때 워크플로우 실행까지 지연 시간, 기본은 500ms
  listenDelay?: number;
}

// Workflow 함수의 타입, @sonamu-kit/tasks와 다른 점은 step을 한번 감싼 형태.
export type WorkflowFunction<Input, Output> = (
  params: Readonly<{
    logger: Logger;
    input: Input;
    step: StepWrapper;
    version: string | null;
  }>,
) => Promise<Output> | Output;

// Workflow를 등록할 때를 위한 타입
export type WorkflowCreateOptions<
  Input,
  Output,
  TSchema extends StandardSchemaV1 | undefined = undefined,
> = Omit<
  WorkflowSpec<SchemaOutput<TSchema, Input>, Output, SchemaInput<TSchema, Input>>,
  "version" | "queue"
> & {
  id: string;
  version: string | null;
  // 실행을 배정할 큐, 지정하지 않으면 "default"
  queue?: string;
  function: WorkflowFunction<SchemaOutput<TSchema, Input>, Output>;
};

// 큐 설정이 없는 프로세스의 기본 실행 옵션 (worker, scheduler 모두 비활성)
const DISABLED_RUNTIME_OPTIONS: ResolvedWorkflowRuntimeOptions = {
  namespaceId: undefined,
  queues: Object.fromEntries([[DEFAULT_WORKFLOW_QUEUE, { concurrency: 1 }]]),
  worker: { enabled: false, queues: [] },
  scheduler: { enabled: false, deduplicate: true },
  workerOptions: { usePubSub: true, listenDelay: 500 },
};

type ScheduledTaskItem = {
  task: ScheduledTask;
  scheduleName: string;
  inputFn: Executable<SchemaInput<unknown, unknown>>;
  workflowId: string;
};

type LifecycleState = "idle" | "started" | "destroyed";

type ScheduleCron = (
  expression: string,
  callback: (ctx: TaskContext) => Promise<void>,
  name: string,
) => ScheduledTask;

/** 테스트나 별도 런타임에서 backend, client, cron 등록을 바꿔 끼우기 위한 의존성 */
export type WorkflowManagerDependencies = {
  backend?: BackendPostgres;
  scheduleCron?: ScheduleCron;
};

const scheduleCronWithSonamuTimezone: ScheduleCron = (expression, callback, name) =>
  cronSchedule(expression, callback, {
    name,
    timezone: Sonamu.config.api.timezone,
    noOverlap: false,
  });

export class WorkflowManager {
  // backend 인스턴스
  readonly #backend: BackendPostgres;

  // OpenWorkflow 인스턴스
  readonly #ow: OpenWorkflow;

  readonly #scheduleCron: ScheduleCron;

  // 큐 이름 -> Worker 인스턴스 (비어 있으면 분산된 서버 환경에서 DB에 publish만 한다고 가정함)
  #workers: Map<string, Worker>;

  // 이 프로세스의 큐, worker, scheduler 옵션
  #runtimeOptions: ResolvedWorkflowRuntimeOptions;

  // 파일 경로 -> 파일에 정의된 워크플로우 메타데이터 목록
  #workflowsMap: Map<string, WorkflowMetadata[]>;

  // "워크플로우 ID + 스케줄 이름" -> Task 정보 및 Input 값, Workflow ID
  #scheduledTasks: Map<string, ScheduledTaskItem>;

  // backend가 준비되어 cron을 등록해도 되는 상태인지 여부
  #schedulerActive: boolean;

  // 발화 후 아직 끝나지 않은 cron 콜백
  #inflightCronCallbacks: Set<Promise<void>>;

  #state: LifecycleState;
  #startPromise: Promise<void> | null;
  #destroyPromise: Promise<void> | null;

  // worker 시작과 중지를 호출 순서대로 하나씩 처리해 이전 풀이 끝나기 전에 새 풀이 뜨지 않게 합니다.
  #workerTransition: Promise<void>;

  // BackendPostgres에서 처리하는 것들이 있어서 Knex 커넥션이 아니라 설정값을 넣어줘야함.
  constructor(
    dbConf: Knex.Config,
    runMigrations: boolean = true,
    runtimeOptions: ResolvedWorkflowRuntimeOptions = DISABLED_RUNTIME_OPTIONS,
    dependencies: WorkflowManagerDependencies = {},
  ) {
    const backendOptions: ConstructorParameters<typeof BackendPostgres>[1] = { runMigrations };
    // undefined를 넘기면 패키지 기본 namespace를 덮어쓰므로 지정한 경우에만 넣습니다.
    if (runtimeOptions.namespaceId !== undefined) {
      backendOptions.namespaceId = runtimeOptions.namespaceId;
    }
    const backend = dependencies.backend ?? new BackendPostgres(dbConf, backendOptions);

    this.#backend = backend;
    this.#ow = new OpenWorkflow({ backend });
    this.#scheduleCron = dependencies.scheduleCron ?? scheduleCronWithSonamuTimezone;
    this.#workers = new Map();
    this.#runtimeOptions = runtimeOptions;

    this.#workflowsMap = new Map();
    this.#scheduledTasks = new Map();
    this.#schedulerActive = false;
    this.#inflightCronCallbacks = new Set();
    this.#state = "idle";
    this.#startPromise = null;
    this.#destroyPromise = null;
    this.#workerTransition = Promise.resolve();
  }

  // Sonamu UI API에서 워크플로우 실행 목록 조회, 취소 등에 사용합니다.
  get backend(): BackendPostgres {
    return this.#backend;
  }

  // 이 프로세스에서 확정된 큐, worker, scheduler 옵션
  get runtimeOptions(): ResolvedWorkflowRuntimeOptions {
    return this.#runtimeOptions;
  }

  // worker 풀이 실행 중인 큐 목록
  get activeWorkerQueues(): string[] {
    return Array.from(this.#workers.keys());
  }

  // cron이 실제로 등록되는 상태인지 여부
  get isSchedulerActive(): boolean {
    return this.#schedulerActive;
  }

  get workflowDefinitions() {
    return Array.from(this.#workflowsMap.values())
      .flat()
      .map((wf) => ({
        id: wf.id,
        name: wf.name,
        version: wf.version,
        queue: wf.queue ?? DEFAULT_WORKFLOW_QUEUE,
        schedules: wf.schedules.map((s) => ({
          name: s.name,
          expression: s.expression,
        })),
        retryPolicy: wf.retryPolicy ? serializeRetryPolicy(wf.retryPolicy) : undefined,
      }));
  }

  /**
   * 정의된 워크플로우 및 워크플로우에 대한 scheduled tasks를 동기화합니다.
   * cron은 start() 이후에만 등록되며, 그 전에는 메타데이터만 기록합니다.
   */
  async synchronize(workflowMap: Map<string, WorkflowMetadata[]>) {
    // allSettled로 등록하므로 실패가 묻히지 않도록 변경 전에 먼저 검증합니다.
    this.validateWorkflowMap(workflowMap);

    // 1. 삭제된 파일은 일괄 삭제
    await Promise.allSettled(
      Array.from(this.#workflowsMap.entries())
        .filter(([key]) => !workflowMap.has(key))
        .flatMap(([, workflows]) =>
          workflows.map((workflow) => {
            return Promise.allSettled([
              ...workflow.schedules.map((schedule) =>
                this.unscheduleTask(schedule.name, workflow.id),
              ),
              this.unregisterWorkflow(workflow),
            ]);
          }),
        ),
    );

    // 2. 새로 추가된 파일은 일괄 등록
    await Promise.allSettled(
      Array.from(workflowMap.entries())
        .filter(([key]) => !this.#workflowsMap.has(key))
        .flatMap(([, workflows]) =>
          workflows.map((workflow) => {
            this.registerWorkflowMetadata(workflow);

            return Promise.allSettled(
              workflow.schedules.map((schedule) => this.scheduleTask(workflow, schedule)),
            );
          }),
        ),
    );

    // 3. 기존과 다른 것을 diff친 다음, 삭제 후 재등록
    await Promise.allSettled(
      Array.from(workflowMap.entries())
        .filter(([key]) => this.#workflowsMap.has(key))
        .map<[string, [WorkflowMetadata[], WorkflowMetadata[]]]>(([key, newWorkflows]) => {
          const previousWorkflows = this.#workflowsMap.get(key);
          assert(previousWorkflows, "previous workflows not found");
          return [key, [previousWorkflows, newWorkflows]];
        })
        .map(async ([, [previousWorkflows, newWorkflows]]) => {
          // 기존 것들을 삭제부터 해야함.
          await Promise.allSettled(
            previousWorkflows
              .filter((prevItem) => !newWorkflows.some((newItem) => newItem.id === prevItem.id))
              .map((prevItem) => {
                return Promise.allSettled([
                  ...prevItem.schedules.map((schedule) =>
                    this.unscheduleTask(schedule.name, prevItem.id),
                  ),
                  this.unregisterWorkflow(prevItem),
                ]);
              }),
          );

          // 새로 추가된 것들을 등록
          await Promise.allSettled(
            newWorkflows
              .filter(
                (newItem) => !previousWorkflows.some((prevItem) => prevItem.id === newItem.id),
              )
              .map(async (newItem) => {
                this.registerWorkflowMetadata(newItem);

                return Promise.allSettled(
                  newItem.schedules.map((schedule) => this.scheduleTask(newItem, schedule)),
                );
              }),
          );
        }),
    );

    this.#workflowsMap = workflowMap;
  }

  /**
   * 등록을 바꾸기 전에 워크플로우 정의 전체를 검증합니다.
   * 정의되지 않은 큐나 잘못된 cron 표현식이 있으면 아무것도 바꾸지 않고 예외를 던집니다.
   */
  validateWorkflowMap(workflowMap: Map<string, WorkflowMetadata[]>) {
    const errors: string[] = [];
    for (const [file, workflows] of workflowMap) {
      for (const workflow of workflows) {
        const queue = workflow.queue ?? DEFAULT_WORKFLOW_QUEUE;
        if (!hasWorkflowQueue(this.#runtimeOptions.queues, queue)) {
          errors.push(
            `workflow ${JSON.stringify(workflow.name)} (${file}) uses queue ${JSON.stringify(queue)}, which is not defined in tasks.queues (defined: ${Object.keys(this.#runtimeOptions.queues).join(", ")})`,
          );
        }
        for (const schedule of workflow.schedules) {
          if (!validateCronExpression(schedule.expression)) {
            errors.push(
              `workflow ${JSON.stringify(workflow.name)} (${file}) schedule ${JSON.stringify(schedule.name)} has an invalid cron expression ${JSON.stringify(schedule.expression)}`,
            );
          }
        }
      }
    }
    if (errors.length > 0) {
      throw new Error(`Invalid workflow definitions:\n- ${errors.join("\n- ")}`);
    }
  }

  // 메타데이터로 워크플로우를 등록합니다.
  private registerWorkflowMetadata(workflow: WorkflowMetadata) {
    this.registerWorkflow({
      id: workflow.id,
      name: workflow.name,
      version: workflow.version ?? null,
      queue: workflow.queue ?? DEFAULT_WORKFLOW_QUEUE,
      schema: workflow.schema,
      function: workflow.fn,
      retryPolicy: workflow.retryPolicy,
    });
  }

  // 워크플로우를 실행
  run<Input, Output, TSchema extends StandardSchemaV1 | undefined = undefined>(
    options: Omit<WorkflowCreateOptions<Input, Output, TSchema>, "function" | "schema" | "id">,
    input: SchemaInput<TSchema, Input>,
  ): Promise<WorkflowRunHandle<Output>> {
    // queue를 생략하면 @sonamu-kit/tasks가 같은 이름과 버전으로 등록된 워크플로우의 큐, 그다음 default를 씁니다.
    return this.#ow.runWorkflow(
      {
        name: options.name,
        version: options.version ?? undefined,
        queue: options.queue,
      },
      input,
    );
  }

  // cron task를 등록, scheduler가 활성화되고 backend가 준비된 뒤에만 실제로 등록함.
  async scheduleTask(
    workflow: Pick<WorkflowMetadata, "id" | "name" | "version"> &
      Partial<Pick<WorkflowMetadata, "queue">>,
    schedule: WorkflowMetadata["schedules"][number],
  ) {
    if (!this.#schedulerActive) {
      return;
    }

    const key = scheduledTaskKey(workflow.id, schedule.name);
    // HMR 등으로 같은 스케줄이 다시 등록되면 이전 cron을 먼저 정리해 중복 실행을 막습니다.
    const previous = this.#scheduledTasks.get(key);
    if (previous) {
      this.#scheduledTasks.delete(key);
      await previous.task.destroy();
    }

    const task = this.#scheduleCron(
      schedule.expression,
      (ctx) => this.trackCronCallback(this.enqueueScheduledRun(workflow, schedule, ctx)),
      schedule.name,
    );

    this.#scheduledTasks.set(key, {
      task,
      scheduleName: schedule.name,
      inputFn: schedule.input,
      workflowId: workflow.id,
    });
    await task.start();
  }

  // 실행 중인 cron 콜백을 기록해 종료 시 backend를 닫기 전에 기다립니다.
  private trackCronCallback(promise: Promise<void>): Promise<void> {
    this.#inflightCronCallbacks.add(promise);
    return promise.finally(() => {
      this.#inflightCronCallbacks.delete(promise);
    });
  }

  // 정기 실행 회차 하나를 큐에 등록합니다.
  private async enqueueScheduledRun(
    workflow: Pick<WorkflowMetadata, "name" | "version"> & Partial<Pick<WorkflowMetadata, "queue">>,
    schedule: WorkflowMetadata["schedules"][number],
    ctx: TaskContext,
  ) {
    // 종료가 시작된 뒤 발화한 콜백은 닫히는 backend에 쓰지 않습니다.
    if (!this.#schedulerActive) {
      return;
    }
    try {
      const { input } = schedule;
      const inputData = await (isFunctionValue(input)
        ? Promise.resolve(input())
        : Promise.resolve(input));

      // node-cron이 넘기는 예정 실행 시각(ctx.date)만 쓰므로 여러 프로세스가 같은 회차에 같은 키를 만듭니다.
      const scheduleKey = this.#runtimeOptions.scheduler.deduplicate
        ? createWorkflowScheduleKey(workflow.name, schedule.name, ctx.date)
        : undefined;

      await this.#ow.runWorkflow(
        {
          name: workflow.name,
          version: workflow.version ?? undefined,
          queue: workflow.queue ?? DEFAULT_WORKFLOW_QUEUE,
        },
        inputData,
        scheduleKey !== undefined ? { scheduleKey } : undefined,
      );
    } catch (error) {
      logger.error("Failed to enqueue scheduled workflow {name} ({schedule}): {error}", {
        name: workflow.name,
        version: workflow.version,
        schedule: schedule.name,
        error,
      });
    }
  }

  // cron task를 중지, workflowId를 생략하면 같은 이름의 스케줄을 모두 중지함.
  async unscheduleTask(name: string, workflowId?: string) {
    const entries = Array.from(this.#scheduledTasks.entries()).filter(
      ([, item]) =>
        item.scheduleName === name && (workflowId === undefined || item.workflowId === workflowId),
    );
    if (entries.length === 0) {
      // scheduler가 비활성이면 애초에 등록하지 않았으므로 정상입니다.
      if (this.#schedulerActive) {
        logger.warn("Scheduled task not found: {name}", { name, workflowId });
      }
      return;
    }

    await Promise.allSettled(
      entries.map(([key, item]) => {
        this.#scheduledTasks.delete(key);
        return Promise.resolve(item.task.stop()).then(() => item.task.destroy());
      }),
    );
  }

  // 워크플로우를 등록, 관련된 스케줄은 별도로 등록해야 함.
  registerWorkflow<Input, Output, TSchema extends StandardSchemaV1 | undefined = undefined>(
    options: WorkflowCreateOptions<Input, Output, TSchema>,
  ): RunnableWorkflow<SchemaOutput<TSchema, Input>, Output, SchemaInput<TSchema, Input>> {
    const fn = async (
      params: Readonly<{
        input: SchemaOutput<TSchema, Input>;
        step: StepApi;
        version: string | null;
      }>,
    ) => {
      const baseContext: Context = {
        transport: "http" as const,
        // 워크플로우에는 HTTP 요청이 없으므로 잘못된 접근을 즉시 드러냅니다.
        get request(): Context["request"] {
          throw new Error("HTTP request is unavailable in workflow context");
        },
        get reply(): Context["reply"] {
          throw new Error("HTTP reply is unavailable in workflow context");
        },
        headers: {},
        createSSE: <T extends ZodObject>(schema: T) => createMockSSEFactory(schema),
        naiteStore: Naite.createStore(),
        locale: "",
        user: null,
        session: null,
      };

      const contextProvider = Sonamu.config.tasks?.contextProvider;
      const context: Context = contextProvider
        ? await Promise.resolve(contextProvider(baseContext))
        : baseContext;

      const step = new StepWrapper(params.step);
      return Sonamu.asyncLocalStorage.run({ context }, () =>
        options.function({
          input: params.input,
          step,
          version: params.version,
          logger: getLogger(convertDomainToCategory(options.name, "workflow")),
        }),
      );
    };

    const workflow = this.#ow.defineWorkflow(
      {
        name: options.name,
        version: options.version ?? undefined,
        queue: options.queue,
        schema: options.schema,
        retryPolicy: options.retryPolicy,
      },
      fn,
    );
    return workflow;
  }

  // 워크플로우를 등록 해제, 관련된 스케줄은 별도로 해제해야 함.
  async unregisterWorkflow(workflow: Pick<WorkflowMetadata, "name" | "version" | "id">) {
    this.#ow.unregisterWorkflow(workflow.name, workflow.version ?? null);
  }

  /**
   * 이 프로세스의 큐, worker, scheduler 옵션을 설정합니다. start() 전에만 호출할 수 있습니다.
   */
  configure(runtimeOptions: ResolvedWorkflowRuntimeOptions) {
    if (this.#state !== "idle") {
      throw new Error("WorkflowManager.configure() must be called before start()");
    }
    if (runtimeOptions.namespaceId !== this.#runtimeOptions.namespaceId) {
      throw new Error("tasks.namespaceId must be passed to the WorkflowManager constructor");
    }
    this.#runtimeOptions = runtimeOptions;
  }

  /**
   * 기존 단일 worker 설정 경로입니다. default 큐 하나를 소비하고 scheduler를 함께 켭니다.
   * @deprecated configure()를 사용하세요.
   */
  setupWorker(options: WorkflowOptions) {
    this.configure({
      namespaceId: this.#runtimeOptions.namespaceId,
      queues: Object.fromEntries([
        [DEFAULT_WORKFLOW_QUEUE, { concurrency: Math.max(1, options.concurrency ?? 1) }],
      ]),
      worker: { enabled: true, queues: [DEFAULT_WORKFLOW_QUEUE] },
      scheduler: { enabled: true, deduplicate: this.#runtimeOptions.scheduler.deduplicate },
      workerOptions: {
        usePubSub: options.usePubSub ?? true,
        listenDelay: options.listenDelay ?? 500,
      },
    });
  }

  /**
   * backend를 초기화한 뒤 설정된 큐마다 독립된 worker를 시작하고, scheduler가 켜져 있으면 cron을 등록합니다.
   * 처음 한 번만 초기화하며, 이후 호출은 같은 Promise를 돌려줍니다.
   */
  start(): Promise<void> {
    if (this.#state === "destroyed") {
      return Promise.reject(new Error("WorkflowManager has already been destroyed"));
    }
    this.#startPromise ??= this.startInternal();
    return this.#startPromise;
  }

  private async startInternal() {
    this.#state = "started";
    await this.#backend.initialize();
    await this.startWorkers();

    if (this.#runtimeOptions.scheduler.enabled) {
      this.#schedulerActive = true;
      const results = await Promise.allSettled(
        Array.from(this.#workflowsMap.values())
          .flat()
          .flatMap((workflow) =>
            workflow.schedules.map((schedule) => this.scheduleTask(workflow, schedule)),
          ),
      );
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length > 0) {
        throw new AggregateError(failures, "Failed to register workflow schedules");
      }
    }
  }

  // 앞선 worker 시작이나 중지가 끝난 뒤에 실행합니다. 실패해도 다음 전환은 계속 진행합니다.
  private runWorkerTransition(transition: () => Promise<void>): Promise<void> {
    const next = this.#workerTransition.then(transition);
    this.#workerTransition = next.catch(() => {});
    return next;
  }

  // 설정된 큐마다 worker를 만들고 시작합니다. 이미 실행 중이거나 정리된 뒤면 아무것도 하지 않습니다.
  private startWorkers() {
    return this.runWorkerTransition(() => this.startWorkersNow());
  }

  private async startWorkersNow() {
    const { worker, queues, workerOptions } = this.#runtimeOptions;
    if (!worker.enabled || this.#workers.size > 0 || this.#state === "destroyed") {
      return;
    }
    for (const queue of worker.queues) {
      if (!hasWorkflowQueue(queues, queue)) {
        throw new Error(`Worker queue ${JSON.stringify(queue)} is not defined in tasks.queues`);
      }
      // 큐마다 슬롯을 따로 두어 긴 작업이 다른 큐의 실행을 막지 않게 합니다.
      this.#workers.set(
        queue,
        this.#ow.newWorker({
          queue,
          concurrency: queues[queue].concurrency,
          usePubSub: workerOptions.usePubSub,
          listenDelay: workerOptions.listenDelay,
        }),
      );
    }
    await Promise.all(Array.from(this.#workers.values()).map((w) => w.start()));
  }

  /**
   * 기존 호출 경로입니다. 처음에는 start()와 같고, stopWorker() 이후에 호출하면 worker를 다시 시작합니다.
   */
  async startWorker() {
    await this.start();
    if (this.#state === "destroyed") {
      return;
    }
    await this.startWorkers();
  }

  // Worker를 모두 중지 (실행 중인 워크플로우가 끝날 때까지 기다림)
  stopWorker() {
    return this.runWorkerTransition(() => this.stopWorkersNow());
  }

  private async stopWorkersNow() {
    const workers = Array.from(this.#workers.values());
    const results = await Promise.allSettled(workers.map((w) => w.stop()));
    // 실행 중인 워크플로우가 모두 끝난 뒤에 비워야 그 사이 새 풀이 뜨지 않습니다.
    this.#workers.clear();
    for (const result of results) {
      if (result.status === "rejected") {
        logger.error("Failed to stop workflow worker: {error}", { error: result.reason });
      }
    }
  }

  // cron task들을 모두 중지하고, 이미 발화한 콜백이 끝날 때까지 기다림
  async stopSchedules() {
    this.#schedulerActive = false;
    await Promise.allSettled(
      Array.from(this.#scheduledTasks.values()).map(({ task }) => Promise.resolve(task.stop())),
    );
    while (this.#inflightCronCallbacks.size > 0) {
      await Promise.allSettled(Array.from(this.#inflightCronCallbacks));
    }
  }

  // cron task들을 모두 정리
  async destroySchedules() {
    await Promise.allSettled(
      Array.from(this.#scheduledTasks.values()).map(({ task }) => Promise.resolve(task.destroy())),
    );
    this.#scheduledTasks.clear();
  }

  /**
   * cron, worker, backend 순서로 정리합니다. 여러 번 호출해도 한 번만 정리합니다.
   */
  destroy(): Promise<void> {
    this.#destroyPromise ??= this.destroyInternal();
    return this.#destroyPromise;
  }

  private async destroyInternal() {
    this.#state = "destroyed";
    // 시작 중이면 시작이 끝난 뒤 정리해야 worker가 남지 않습니다.
    await this.#startPromise?.catch(() => {});
    await this.stopSchedules();
    await this.stopWorker();
    await this.destroySchedules();
    await this.#backend.stop();
  }

  [Symbol.asyncDispose]() {
    return this.destroy();
  }
}

function scheduledTaskKey(workflowId: string, scheduleName: string) {
  return JSON.stringify([workflowId, scheduleName]);
}
