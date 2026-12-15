import { randomUUID } from "node:crypto";

import { type Backend } from "./backend";
import { resolveQueueName } from "./core/queue";
import { type WorkflowRun } from "./core/workflow";
import { type OnSubscribed } from "./database/pubsub";
import { executeWorkflow } from "./execution";
import { type WorkflowRegistry, type WorkflowRegistrySnapshot } from "./registry";
import { type Workflow } from "./workflow";

const DEFAULT_LEASE_DURATION_MS = 30 * 1000; // 30s
const DEFAULT_POLL_INTERVAL_MS = 100; // 100ms
const DEFAULT_CONCURRENCY = 1;
// 구독에 실패했을 때 다시 시도하기까지 기다리는 시간입니다. 폴링은 그동안에도 계속됩니다.
const SUBSCRIBE_RETRY_DELAY_MS = 1000;

/** 구독 콜백 하나의 활성 상태입니다. 해제되면 늦게 도착한 알림을 무시합니다. */
interface SubscriptionListener {
  active: boolean;
}

/**
 * Configures how a Worker polls the backend, leases workflow runs, and
 * registers workflows.
 */
export interface WorkerOptions {
  backend: Backend;
  registry: WorkflowRegistry;
  concurrency?: number | undefined;
  usePubSub?: boolean;
  listenDelay?: number;
  /** 이 워커가 소비할 큐 이름입니다. 지정하지 않으면 "default" 큐를 소비합니다. */
  queue?: string | undefined;
}

/**
 * Runs workflows by polling the backend, dispatching runs across a concurrency
 * pool, and heartbeating/extending leases.
 */
export class Worker {
  // 이 워커가 소비하는 큐 이름
  private readonly queue: string;
  private readonly backend: Backend;
  private readonly workerIds: string[];
  // 실행이나 claim에 쓰이지 않는 슬롯의 worker ID. 슬롯 예약은 동기적으로 이 배열에서 꺼냅니다.
  private readonly idleWorkerIds: string[];
  private readonly registry: WorkflowRegistry;
  private readonly activeExecutions = new Set<WorkflowExecution>();
  private readonly activeSubscriptionCallbacks = new Set<Promise<void>>();
  private running = false;
  private loopPromise: Promise<void> | null = null;
  // 진행 중인 종료 처리. start()는 이것이 끝난 뒤에 시작해 이전 실행과 겹치지 않습니다.
  private stopPromise: Promise<void> | null = null;
  // stop()마다 증가합니다. 종료를 기다리던 start()가 그 뒤의 stop() 요청을 덮어쓰지 않게 합니다.
  private startRequest = 0;
  private subscribeInFlight = false;
  private subscribeRetryTimer: NodeJS.Timeout | null = null;
  // 해제 함수를 돌려준 구독. stop()에서 이 워커의 콜백만 떼어냅니다.
  private subscriptionDispose: (() => void) | null = null;
  // 해제할 수 없는 기존 백엔드 구독. 재시작해도 콜백을 중복 등록하지 않도록 유지합니다.
  private legacySubscription = false;

  private usePubSub: boolean;
  private listenDelay: number;

  constructor(options: WorkerOptions) {
    this.backend = options.backend;
    this.registry = options.registry;
    this.queue = resolveQueueName(options.queue);
    this.usePubSub = options.usePubSub ?? true;
    this.listenDelay = options.listenDelay ?? 500;

    const concurrency = Math.max(DEFAULT_CONCURRENCY, options.concurrency ?? DEFAULT_CONCURRENCY);

    // generate worker IDs for every concurrency slot
    this.workerIds = Array.from({ length: concurrency }, () => randomUUID());
    this.idleWorkerIds = [...this.workerIds];
  }

  /**
   * Start the worker. It will begin polling for and executing workflows.
   * @returns Promise resolved when started
   */
  async start(): Promise<void> {
    const request = ++this.startRequest;
    while (this.stopPromise) await this.stopPromise;
    if (request !== this.startRequest) return;
    if (this.running) return;
    this.running = true;
    this.ensureSubscription();
    this.loopPromise = this.runLoop();
    await Promise.resolve();
  }

  /**
   * Stop the worker gracefully. Waits for all active workflow runs to complete
   * before returning.
   * @returns Promise resolved when stopped
   */
  stop(): Promise<void> {
    this.startRequest++;
    if (this.running) {
      this.running = false;
      this.detachSubscription();
    }
    if (!this.stopPromise) {
      const draining = this.drain();
      this.stopPromise = draining;
      const clear = () => {
        if (this.stopPromise === draining) this.stopPromise = null;
      };
      draining.then(clear, clear);
    }
    return this.stopPromise;
  }

  /**
   * 폴링 루프, 알림 처리, claim과 실행이 모두 끝날 때까지 기다립니다.
   * @returns Promise resolved when drained
   */
  private async drain(): Promise<void> {
    // wait for the poll loop to stop
    if (this.loopPromise) await this.loopPromise;

    // wait for in-flight pub/sub callbacks to finish their delayed tick checks
    while (this.activeSubscriptionCallbacks.size > 0) {
      await Promise.allSettled(this.activeSubscriptionCallbacks);
    }

    // 진행 중인 claim과 실행이 모두 슬롯을 반납할 때까지 기다립니다.
    while (this.idleWorkerIds.length < this.workerIds.length) await sleep(100);
  }

  /**
   * Processes one round of work claims and execution. Exposed for testing.
   * Returns the number of workflow runs claimed.
   * @returns Number of workflow runs claimed
   */
  async tick(): Promise<number> {
    // 폴링 루프와 pub/sub 콜백의 tick이 겹쳐도 상한을 넘지 않도록 await 전에 슬롯을 예약합니다.
    const reservedWorkerIds = this.idleWorkerIds.splice(0);
    if (reservedWorkerIds.length === 0) return 0;

    // claim 조건과 실행 대상 조회에 같은 복사본을 써서 등록 변경과의 경합을 막습니다.
    const snapshot = this.registry.snapshot();
    const claims = reservedWorkerIds.map((workerId) =>
      this.claimAndProcessWorkflowRunInBackground(workerId, snapshot),
    );

    const claimed = await Promise.all(claims);
    return claimed.filter((run) => run !== null).length;
  }

  /**
   * 슬롯을 반납합니다.
   * @param workerId - 반납할 슬롯의 worker ID
   */
  private releaseWorkerId(workerId: string): void {
    this.idleWorkerIds.push(workerId);
  }

  /**
   * 알림 구독이 없으면 요청합니다. 요청이 진행 중이거나 재시도를 기다리는 중이면 새로 요청하지 않습니다.
   * 실패하면 일정 시간 뒤 다시 시도하고, 그동안 폴링은 계속됩니다.
   */
  private ensureSubscription(): void {
    if (!this.usePubSub || !this.running) return;
    if (
      this.legacySubscription ||
      this.subscriptionDispose ||
      this.subscribeInFlight ||
      this.subscribeRetryTimer
    ) {
      return;
    }

    this.subscribeInFlight = true;
    const listener: SubscriptionListener = { active: true };
    const callback: OnSubscribed = (result) => this.onSubscriptionEvent(listener, result);

    let request: Promise<void | (() => void)>;
    try {
      request = Promise.resolve(this.backend.subscribe(callback));
    } catch (error) {
      request = Promise.reject(error);
    }

    request.then(
      (dispose) => {
        this.subscribeInFlight = false;
        if (dispose === undefined) {
          // 해제할 수 없는 구독은 유지하고 다음 start()에서 콜백을 중복 등록하지 않습니다.
          this.legacySubscription = true;
          return;
        }
        const detach = () => {
          listener.active = false;
          dispose();
        };
        // 요청 중에 stop()됐고 다시 시작되지 않았다면 늦게 생긴 구독을 바로 해제합니다.
        if (!this.running) {
          disposeSafely(detach);
          return;
        }
        this.subscriptionDispose = detach;
      },
      (error) => {
        this.subscribeInFlight = false;
        listener.active = false;
        if (!this.running) return;
        console.error("Worker subscribe failed, retrying:", error);
        this.subscribeRetryTimer = setTimeout(() => {
          this.subscribeRetryTimer = null;
          this.ensureSubscription();
        }, SUBSCRIBE_RETRY_DELAY_MS);
      },
    );
  }

  /**
   * 이 워커의 구독 콜백을 떼어내고 예약된 재시도를 취소합니다. 다른 워커의 구독에는 영향을 주지 않습니다.
   */
  private detachSubscription(): void {
    if (this.subscribeRetryTimer) {
      clearTimeout(this.subscribeRetryTimer);
      this.subscribeRetryTimer = null;
    }
    const dispose = this.subscriptionDispose;
    this.subscriptionDispose = null;
    if (dispose) disposeSafely(dispose);
  }

  /**
   * 해제되지 않은 구독의 알림을 처리하고 stop()이 기다릴 수 있도록 추적합니다.
   * @param listener - 알림을 받은 구독 콜백의 상태
   * @param result - 알림 결과
   * @returns 처리가 끝나면 resolve되는 Promise
   */
  private onSubscriptionEvent(
    listener: SubscriptionListener,
    result: Readonly<{ ok: boolean }>,
  ): Promise<void> {
    if (!listener.active || !this.running) return Promise.resolve();
    const callbackPromise = this.handleSubscriptionEvent(result);
    this.activeSubscriptionCallbacks.add(callbackPromise);
    return callbackPromise.finally(() => {
      this.activeSubscriptionCallbacks.delete(callbackPromise);
    });
  }

  /*
   * Main run loop that continuously ticks while the worker is running.
   * Only sleeps when no work was claimed to avoid busy-waiting.
   */
  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        const claimedCount = await this.tick();
        // only sleep if we didn't claim any work
        if (claimedCount === 0) {
          await sleep(DEFAULT_POLL_INTERVAL_MS);
        }
      } catch (error) {
        console.error("Worker tick failed:", error);
        await sleep(DEFAULT_POLL_INTERVAL_MS);
      }
    }
  }

  private async handleSubscriptionEvent(result: Readonly<{ ok: boolean }>): Promise<void> {
    if (!result.ok || !this.running) {
      return;
    }

    await sleep(this.listenDelay);
    if (!this.running) {
      return;
    }

    try {
      await this.tick();
    } catch (error) {
      console.error("Worker tick failed:", error);
    }
  }

  /*
   * Claim and process a workflow run for the given worker ID. Do not await the
   * processing here to avoid blocking the caller.
   * Returns the claimed workflow run, or null if none was available.
   */
  private async claimAndProcessWorkflowRunInBackground(
    workerId: string,
    snapshot: WorkflowRegistrySnapshot,
  ): Promise<WorkflowRun | null> {
    let workflowRun: WorkflowRun | null;
    try {
      // 담당 큐에서 이 프로세스가 실행할 수 있는 워크플로만 가져옵니다.
      workflowRun = await this.backend.claimWorkflowRun({
        workerId,
        leaseDurationMs: DEFAULT_LEASE_DURATION_MS,
        queue: this.queue,
        workflows: snapshot.workflows,
      });
    } catch (error) {
      this.releaseWorkerId(workerId);
      throw error;
    }
    if (!workflowRun) {
      this.releaseWorkerId(workerId);
      return null;
    }

    const workflow = snapshot.get(workflowRun.workflowName, workflowRun.version);
    if (!workflow) {
      // workflows 조건을 지원하지 않는 백엔드에 대비해 기존처럼 재시도로 돌려보냅니다.
      // 빈 문자열 버전도 버전 없음(null)과 구분해 기록합니다.
      const versionStr =
        workflowRun.version === null ? "" : ` (version: ${JSON.stringify(workflowRun.version)})`;
      try {
        await this.backend.failWorkflowRun({
          workflowRunId: workflowRun.id,
          workerId,
          error: {
            message: `Workflow "${workflowRun.workflowName}"${versionStr} is not registered`,
          },
        });
      } finally {
        this.releaseWorkerId(workerId);
      }
      return null;
    }

    // create execution and start processing *async* w/o blocking
    const execution = new WorkflowExecution({
      backend: this.backend,
      workflowRun,
      workerId,
    });
    this.activeExecutions.add(execution);

    this.processExecutionInBackground(execution, workflow)
      .catch(() => {
        // errors are already handled in processExecution
      })
      .finally(() => {
        execution.stopHeartbeat();
        this.activeExecutions.delete(execution);
        this.releaseWorkerId(workerId);
      });

    return workflowRun;
  }

  /**
   * Process a workflow execution, handling heartbeats, step execution, and
   * marking success or failure.
   * @param execution - Workflow execution
   * @param workflow - Workflow to execute
   * @returns Promise resolved when processing completes
   */
  private async processExecutionInBackground(
    execution: WorkflowExecution,
    workflow: Workflow<unknown, unknown, unknown>,
  ): Promise<void> {
    // start heartbeating
    execution.startHeartbeat();

    try {
      await executeWorkflow({
        backend: this.backend,
        workflowRun: execution.workflowRun,
        workflowFn: workflow.fn,
        workflowVersion: execution.workflowRun.version,
        workerId: execution.workerId,
        retryPolicy: workflow.spec.retryPolicy,
        signal: execution.signal,
      });
    } catch (error) {
      if (execution.signal.aborted) {
        return;
      }

      // specifically for unexpected errors in the execution wrapper itself, not
      // for business logic errors (those are handled inside executeWorkflow)
      console.error(
        `Critical error during workflow execution for run ${execution.workflowRun.id}:`,
        error,
      );
    }
  }
}

/**
 * Configures the options for a WorkflowExecution.
 */
interface WorkflowExecutionOptions {
  backend: Backend;
  workflowRun: WorkflowRun;
  workerId: string;
}

/**
 * Tracks a claimed workflow run and maintains its heartbeat lease for the
 * worker.
 */
class WorkflowExecution {
  private backend: Backend;
  workflowRun: WorkflowRun;
  workerId: string;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private abortController = new AbortController();

  constructor(options: WorkflowExecutionOptions) {
    this.backend = options.backend;
    this.workflowRun = options.workflowRun;
    this.workerId = options.workerId;
  }

  /**
   * 외부에서 abort 여부를 확인할 수 있는 signal입니다.
   * heartbeat 실패 시 abort됩니다.
   */
  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  /**
   * Start the heartbeat loop for this execution, heartbeating at half the lease
   * duration.
   */
  startHeartbeat(): void {
    const leaseDurationMs = DEFAULT_LEASE_DURATION_MS;
    const heartbeatIntervalMs = leaseDurationMs / 2;

    this.heartbeatTimer = setInterval(() => {
      this.backend
        .extendWorkflowRunLease({
          workflowRunId: this.workflowRun.id,
          workerId: this.workerId,
          leaseDurationMs,
        })
        .catch((_error) => {
          // lease 연장 실패에는 heartbeat를 중단하고 abort 신호를 보냅니다.
          this.abortController.abort();
          this.stopHeartbeat();
        });
    }, heartbeatIntervalMs);
  }

  /**
   * Stop the heartbeat loop.
   */
  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

/**
 * Sleep for a given duration.
 * @param ms - Milliseconds to sleep
 * @returns Promise resolved after sleeping
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 구독 해제 함수를 호출하고, 실패해도 종료 흐름을 막지 않도록 기록만 합니다.
 * @param dispose - 구독 해제 함수
 */
function disposeSafely(dispose: () => void): void {
  try {
    dispose();
  } catch (error) {
    console.error("Worker unsubscribe failed:", error);
  }
}
