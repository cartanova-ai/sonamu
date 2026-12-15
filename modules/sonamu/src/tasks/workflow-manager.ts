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

type ScheduleWorkflow = Pick<WorkflowMetadata, "id" | "name" | "version"> &
  Partial<Pick<WorkflowMetadata, "queue">>;

// 등록을 요청받은 스케줄, scheduler가 켜지면 이 목록대로 cron을 등록합니다.
type ScheduleRequest = {
  workflow: ScheduleWorkflow;
  schedule: WorkflowMetadata["schedules"][number];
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

  // "워크플로우 ID + 스케줄 이름" -> 등록 요청, 시작 전이나 scheduler가 꺼진 동안의 요청도 보관합니다.
  #scheduleRequests: Map<string, ScheduleRequest>;

  // backend가 준비되어 cron을 등록해도 되는 상태인지 여부
  #schedulerActive: boolean;

  // 발화 후 아직 끝나지 않은 cron 콜백
  #inflightCronCallbacks: Set<Promise<void>>;

  // 등록에서 빠졌지만 정리에 실패한 cron, destroySchedules()에서 다시 정리합니다.
  #retiredTasks: Set<ScheduledTask>;

  // stopSchedules()가 호출된 뒤에는 시작 중인 start()도 cron을 다시 켜지 않습니다.
  #schedulesStopped: boolean;

  // 동기화, cron 등록과 해제, 중지를 호출 순서대로 하나씩 처리해 서로 끼어들지 않게 합니다.
  #scheduleTransition: Promise<void>;

  #state: LifecycleState;
  #startPromise: Promise<void> | null;
  // start()가 실패해 rollbackFailedStart()로 되돌릴 수 있는 상태인지 여부
  #startFailed: boolean;
  #destroyPromise: Promise<void> | null;

  // worker 시작과 중지를 호출 순서대로 하나씩 처리해 이전 풀이 끝나기 전에 새 풀이 뜨지 않게 합니다.
  #workerTransition: Promise<void>;

  // 마지막으로 요청된 worker 상태, 시작 중에 stopWorker()가 오면 이후 시작 단계가 worker를 켜지 않습니다.
  #workerRequested: boolean;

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
    this.#scheduleRequests = new Map();
    this.#schedulerActive = false;
    this.#inflightCronCallbacks = new Set();
    this.#retiredTasks = new Set();
    this.#schedulesStopped = false;
    this.#scheduleTransition = Promise.resolve();
    this.#state = "idle";
    this.#startPromise = null;
    this.#startFailed = false;
    this.#destroyPromise = null;
    this.#workerTransition = Promise.resolve();
    this.#workerRequested = true;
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
   * 검증에 실패하면 아무것도 바꾸지 않고, 등록 중 실패하면 실제로 반영된 것만 기록한 뒤 예외를 던집니다.
   */
  synchronize(workflowMap: Map<string, WorkflowMetadata[]>): Promise<void> {
    return this.runScheduleTransition(() => this.synchronizeNow(workflowMap));
  }

  private async synchronizeNow(workflowMap: Map<string, WorkflowMetadata[]>) {
    this.validateWorkflowMap(workflowMap);

    // 파일이 바뀌면 다시 평가되어 id가 새로 생기므로, 파일과 무관하게 id로 비교해야 파일 이동도 처리됩니다.
    const previous = Array.from(this.#workflowsMap.values()).flat();
    const nextIds = new Set(
      Array.from(workflowMap.values()).flatMap((wfs) => wfs.map((wf) => wf.id)),
    );
    const previousIds = new Set(previous.map((wf) => wf.id));
    const applied = new Set(previousIds);
    const errors: unknown[] = [];

    // 1. 바뀌거나 삭제된 것을 먼저 해제해야 같은 이름과 버전의 새 정의를 등록할 수 있습니다.
    for (const workflow of previous.filter((wf) => !nextIds.has(wf.id))) {
      for (const schedule of workflow.schedules) {
        errors.push(...(await this.unscheduleTaskNow(schedule.name, workflow.id)));
      }
      this.#ow.unregisterWorkflow(workflow.name, workflow.version ?? null);
      applied.delete(workflow.id);
    }

    // 2. 새로 추가된 것을 등록하고, 실패한 정의는 기록하지 않아 다음 동기화에서 다시 시도합니다.
    for (const workflow of Array.from(workflowMap.values()).flat()) {
      if (previousIds.has(workflow.id)) {
        continue;
      }
      try {
        this.registerWorkflowMetadata(workflow);
      } catch (error) {
        errors.push(error);
        continue;
      }
      try {
        for (const schedule of workflow.schedules) {
          await this.scheduleTaskNow(workflow, schedule);
        }
        applied.add(workflow.id);
      } catch (error) {
        errors.push(error);
        for (const schedule of workflow.schedules) {
          errors.push(...(await this.unscheduleTaskNow(schedule.name, workflow.id)));
        }
        this.#ow.unregisterWorkflow(workflow.name, workflow.version ?? null);
      }
    }

    this.#workflowsMap = new Map(
      Array.from(workflowMap.entries()).map(([file, wfs]) => [
        file,
        wfs.filter((wf) => applied.has(wf.id)),
      ]),
    );
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to synchronize workflows");
    }
  }

  /**
   * 등록을 바꾸기 전에 워크플로우 정의 전체를 검증합니다.
   * 정의되지 않은 큐, 잘못된 cron 표현식, 한 워크플로우 안의 중복 스케줄 이름,
   * 파일 전체에서 이름과 버전이 같은 정의가 있으면 아무것도 바꾸지 않고 예외를 던집니다.
   */
  validateWorkflowMap(workflowMap: Map<string, WorkflowMetadata[]>) {
    const errors: string[] = [];
    // 이름과 버전 -> 처음 정의한 파일, 버전 null과 빈 문자열은 서로 다른 버전입니다.
    const definedAt = new Map<string, string>();
    const ids = new Set<string>();
    for (const [file, workflows] of workflowMap) {
      for (const workflow of workflows) {
        const queue = workflow.queue ?? DEFAULT_WORKFLOW_QUEUE;
        if (!hasWorkflowQueue(this.#runtimeOptions.queues, queue)) {
          errors.push(
            `workflow ${JSON.stringify(workflow.name)} (${file}) uses queue ${JSON.stringify(queue)}, which is not defined in tasks.queues (defined: ${Object.keys(this.#runtimeOptions.queues).join(", ")})`,
          );
        }
        const version = workflow.version ?? null;
        const nameKey = JSON.stringify([workflow.name, version]);
        const firstFile = definedAt.get(nameKey);
        if (firstFile !== undefined) {
          errors.push(
            `workflow ${JSON.stringify(workflow.name)} version ${JSON.stringify(version)} is defined more than once (${firstFile}, ${file})`,
          );
        } else {
          definedAt.set(nameKey, file);
        }
        if (ids.has(workflow.id)) {
          errors.push(
            `workflow ${JSON.stringify(workflow.name)} (${file}) has a duplicate id ${JSON.stringify(workflow.id)}`,
          );
        }
        ids.add(workflow.id);
        const scheduleNames = new Set<string>();
        for (const schedule of workflow.schedules) {
          if (scheduleNames.has(schedule.name)) {
            errors.push(
              `workflow ${JSON.stringify(workflow.name)} (${file}) has duplicate schedule name ${JSON.stringify(schedule.name)}`,
            );
          }
          scheduleNames.add(schedule.name);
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

  /**
   * cron task를 등록합니다. 같은 워크플로우 ID와 스케줄 이름이면 이전 등록을 교체합니다.
   * start() 전이나 scheduler가 꺼진 동안에는 요청만 기록하고, scheduler가 켜지고 backend가 준비되면 cron을 등록합니다.
   * queue를 생략하면 실행 시점에 같은 이름과 버전으로 등록된 워크플로우의 큐를 따릅니다.
   */
  scheduleTask(
    workflow: ScheduleWorkflow,
    schedule: WorkflowMetadata["schedules"][number],
  ): Promise<void> {
    return this.runScheduleTransition(() => this.scheduleTaskNow(workflow, schedule));
  }

  private async scheduleTaskNow(
    workflow: ScheduleWorkflow,
    schedule: WorkflowMetadata["schedules"][number],
  ) {
    const key = scheduledTaskKey(workflow.id, schedule.name);
    const request: ScheduleRequest = { workflow, schedule };
    this.#scheduleRequests.set(key, request);
    try {
      await this.activateSchedule(key, request);
    } catch (error) {
      // 호출자가 실패를 받으므로 요청도 남기지 않아 이후 시작에서 다시 켜지지 않게 합니다.
      if (this.#scheduleRequests.get(key) === request) {
        this.#scheduleRequests.delete(key);
      }
      throw error;
    }
  }

  // 요청된 스케줄의 cron을 등록합니다. scheduler가 비활성이면 아무것도 하지 않습니다.
  private async activateSchedule(key: string, { workflow, schedule }: ScheduleRequest) {
    if (!this.#schedulerActive) {
      return;
    }

    // HMR 등으로 같은 스케줄이 다시 등록되면 이전 cron을 먼저 정리해 중복 실행을 막습니다.
    const previous = this.#scheduledTasks.get(key);
    if (previous) {
      this.#scheduledTasks.delete(key);
      const errors = await this.disposeTask(previous.task);
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          `Failed to replace scheduled task ${JSON.stringify(schedule.name)}`,
        );
      }
    }
    // 이전 cron을 정리하는 사이 중지되었으면 새 cron을 켜지 않습니다.
    if (!this.#schedulerActive) {
      return;
    }

    const task = this.#scheduleCron(
      schedule.expression,
      (ctx) =>
        // 교체되거나 해제된 뒤 늦게 발화한 콜백은 실행을 만들지 않습니다.
        this.#scheduledTasks.get(key)?.task === task
          ? this.trackCronCallback(this.enqueueScheduledRun(workflow, schedule, ctx))
          : Promise.resolve(),
      schedule.name,
    );
    try {
      await task.start();
    } catch (error) {
      for (const disposeError of await this.disposeTask(task)) {
        logger.error("Failed to dispose scheduled task after start failure: {error}", {
          error: disposeError,
        });
      }
      throw error;
    }
    this.#scheduledTasks.set(key, {
      task,
      scheduleName: schedule.name,
      inputFn: schedule.input,
      workflowId: workflow.id,
    });
  }

  // cron을 중지하고 정리합니다. 정리에 실패하면 나중에 다시 정리하도록 남겨 두고, 발생한 오류를 모두 돌려줍니다.
  private async disposeTask(task: ScheduledTask): Promise<unknown[]> {
    this.#retiredTasks.delete(task);
    const errors: unknown[] = [];
    try {
      await task.stop();
    } catch (error) {
      errors.push(error);
    }
    try {
      await task.destroy();
    } catch (error) {
      errors.push(error);
      this.#retiredTasks.add(task);
    }
    return errors;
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
    workflow: ScheduleWorkflow,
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

      // queue를 생략하면 @sonamu-kit/tasks가 같은 이름과 버전으로 등록된 워크플로우의 큐, 그다음 default를 씁니다.
      await this.#ow.runWorkflow(
        {
          name: workflow.name,
          version: workflow.version ?? undefined,
          queue: workflow.queue,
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
  async unscheduleTask(name: string, workflowId?: string): Promise<void> {
    const errors = await this.runScheduleTransition(() => this.unscheduleTaskNow(name, workflowId));
    if (errors.length > 0) {
      throw new AggregateError(errors, `Failed to unschedule task ${JSON.stringify(name)}`);
    }
  }

  // 해제하고 정리 중 발생한 오류 목록을 돌려줍니다.
  private async unscheduleTaskNow(name: string, workflowId?: string): Promise<unknown[]> {
    const matches = (scheduleName: string, id: string) =>
      scheduleName === name && (workflowId === undefined || id === workflowId);
    const requests = Array.from(this.#scheduleRequests.entries()).filter(([, request]) =>
      matches(request.schedule.name, request.workflow.id),
    );
    for (const [key] of requests) {
      this.#scheduleRequests.delete(key);
    }
    const entries = Array.from(this.#scheduledTasks.entries()).filter(([, item]) =>
      matches(item.scheduleName, item.workflowId),
    );
    if (requests.length === 0 && entries.length === 0) {
      logger.warn("Scheduled task not found: {name}", { name, workflowId });
      return [];
    }

    const results = await Promise.all(
      entries.map(([key, item]) => {
        this.#scheduledTasks.delete(key);
        return this.disposeTask(item.task);
      }),
    );
    return results.flat();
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
    if (this.#startPromise === null) {
      // 시작 전에 호출한 stopWorker()가 이번 시작을 막지 않도록 시작할 때 worker 요청을 켭니다.
      this.#workerRequested = true;
      this.#startPromise = this.startInternal();
    }
    return this.#startPromise;
  }

  private async startInternal() {
    this.#state = "started";
    try {
      await this.#backend.initialize();
      // backend 초기화 중 destroy()가 호출되었으면 worker와 cron을 켜지 않습니다.
      if (this.isDestroyed()) {
        return;
      }
      await this.startWorkers();
      if (this.#runtimeOptions.scheduler.enabled) {
        await this.runScheduleTransition(() => this.startSchedulesNow());
      }
    } catch (error) {
      this.#startFailed = true;
      throw error;
    }
  }

  /**
   * start()가 실패했으면 그 시작이 띄운 cron과 worker를 정리하고 시작 전 상태로 되돌려 configure()와 start()를
   * 다시 호출할 수 있게 합니다. 워크플로우 정의, 스케줄 요청, backend는 그대로 유지합니다.
   * 정리된 manager, 시작에 성공했거나 시작 중인 manager, 정리 뒤에도 worker나 cron이 남은 manager는 되돌리지 않습니다.
   * 한 정리 단계가 실패해도 나머지 단계를 계속하고 오류는 기록만 합니다. 정리에 실패한 cron은
   * 늦은 콜백이 실행을 만들지 않으며 destroy() 때 다시 정리하므로 되돌리기를 막지 않습니다.
   * @returns 되돌렸으면 true
   */
  async rollbackFailedStart(): Promise<boolean> {
    if (this.#state !== "started" || !this.#startFailed) {
      return false;
    }
    // 일부 큐 worker나 cron만 뜬 뒤 실패할 수 있으므로 등록 순서의 역순으로 모두 멈춥니다.
    // destroySchedules()와 달리 요청은 남겨 다시 시작할 때 같은 스케줄을 등록합니다.
    const steps = [
      () => this.stopSchedules(),
      () => this.stopWorker(),
      () => this.runScheduleTransition(() => this.disposeAllTasksNow()),
    ];
    for (const step of steps) {
      await step().catch((error) => {
        logger.error("Failed to roll back workflow start: {error}", { error });
      });
    }
    if (
      this.#state !== "started" ||
      !this.#startFailed ||
      this.#workers.size > 0 ||
      this.#scheduledTasks.size > 0
    ) {
      return false;
    }
    this.#state = "idle";
    this.#startPromise = null;
    this.#startFailed = false;
    this.#schedulerActive = false;
    this.#schedulesStopped = false;
    return true;
  }

  // 요청된 스케줄의 cron을 모두 등록합니다. 그 사이 종료나 중지가 시작되었으면 켜지 않습니다.
  private async startSchedulesNow() {
    if (this.#state === "destroyed" || this.#schedulesStopped) {
      return;
    }
    this.#schedulerActive = true;
    const failures: unknown[] = [];
    // 실패해도 요청은 남겨 rollbackFailedStart() 뒤 다시 시작할 때 등록합니다.
    for (const [key, request] of Array.from(this.#scheduleRequests.entries())) {
      try {
        await this.activateSchedule(key, request);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "Failed to register workflow schedules");
    }
  }

  // await 뒤에 다시 확인할 때 타입 좁히기에 걸리지 않도록 메서드로 읽습니다.
  private isDestroyed() {
    return this.#state === "destroyed";
  }

  // 앞선 동기화나 cron 등록, 중지가 끝난 뒤에 실행합니다. 실패해도 다음 작업은 계속 진행합니다.
  private runScheduleTransition<T>(transition: () => Promise<T>): Promise<T> {
    const next = this.#scheduleTransition.then(transition);
    this.#scheduleTransition = next.then(
      () => {},
      () => {},
    );
    return next;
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
    if (
      !worker.enabled ||
      !this.#workerRequested ||
      this.#workers.size > 0 ||
      this.#state === "destroyed"
    ) {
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
   * 시작이 끝나기 전에 stopWorker()가 호출되면 마지막 요청대로 worker를 켜지 않습니다.
   */
  async startWorker() {
    this.#workerRequested = true;
    await this.start();
    if (this.#state === "destroyed") {
      return;
    }
    // 시작 단계에서 이미 켰으면 아무것도 하지 않고, 그 사이 중지되었다면 마지막 요청에 따라 다시 켭니다.
    await this.startWorkers();
  }

  // Worker를 모두 중지 (실행 중인 워크플로우가 끝날 때까지 기다림)
  stopWorker() {
    // 순서를 기다리기 전에 표시해야 진행 중인 시작이 worker를 다시 켜지 않습니다.
    this.#workerRequested = false;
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
  stopSchedules(): Promise<void> {
    // 대기 중인 등록이 cron을 켜지 않도록 순서를 기다리기 전에 먼저 표시합니다.
    this.#schedulerActive = false;
    this.#schedulesStopped = true;
    const stopping = this.runScheduleTransition(async () => {
      const errors = await settleErrors(
        Array.from(this.#scheduledTasks.values()).map(async ({ task }) => task.stop()),
      );
      for (const error of errors) {
        logger.error("Failed to stop scheduled task: {error}", { error });
      }
    });
    // 콜백이 스케줄 해제처럼 직렬화된 작업을 기다릴 수 있으므로 콜백 대기는 순서 밖에서 합니다.
    return stopping.then(async () => {
      while (this.#inflightCronCallbacks.size > 0) {
        await Promise.allSettled(Array.from(this.#inflightCronCallbacks));
      }
    });
  }

  // cron task들을 모두 정리하고 스케줄 요청도 비워 이후 시작에서 다시 켜지지 않게 합니다.
  destroySchedules(): Promise<void> {
    return this.runScheduleTransition(async () => {
      this.#scheduleRequests.clear();
      await this.disposeAllTasksNow();
    });
  }

  // 등록된 cron을 모두 정리합니다. 앞서 정리에 실패해 남겨 둔 cron도 함께 다시 정리합니다.
  private async disposeAllTasksNow() {
    const tasks = [
      ...Array.from(this.#scheduledTasks.values(), ({ task }) => task),
      ...this.#retiredTasks,
    ];
    this.#scheduledTasks.clear();
    const errors = (await Promise.all(tasks.map((task) => this.disposeTask(task)))).flat();
    for (const error of errors) {
      logger.error("Failed to destroy scheduled task: {error}", { error });
    }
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
    // 시작 중인 start()가 cron을 새로 켜지 않도록 기다리기 전에 표시합니다.
    this.#schedulerActive = false;
    this.#schedulesStopped = true;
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

// 모두 끝날 때까지 기다린 뒤 실패한 것들의 오류만 모읍니다.
async function settleErrors(promises: Promise<unknown>[]): Promise<unknown[]> {
  const results = await Promise.allSettled(promises);
  return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
}
