import os from "node:os";

import { type SonamuTaskOptions } from "../api/config";

/** 큐를 지정하지 않은 워크플로와 기존 실행 행이 쓰는 큐 이름 */
export const DEFAULT_WORKFLOW_QUEUE = "default";

/** 큐 하나의 프로세스별 실행 설정 */
export type WorkflowQueueOptions = {
  // 이 프로세스에서 해당 큐를 동시에 실행할 최대 개수
  concurrency: number;
};

/** 역할과 큐 해석에 필요한 tasks 설정 */
export type WorkflowRuntimeConfigInput = Pick<
  SonamuTaskOptions,
  "namespaceId" | "queues" | "worker" | "scheduler" | "enableWorker" | "workerOptions"
>;

/** 설정, 환경변수, 기본값을 합쳐 확정한 tasks 실행 옵션 */
export type ResolvedWorkflowRuntimeOptions = {
  namespaceId: string | undefined;
  // 항상 default 큐를 포함합니다. 조회는 hasWorkflowQueue로 합니다.
  queues: Record<string, WorkflowQueueOptions>;
  worker: {
    enabled: boolean;
    // worker.enabled가 false이면 빈 배열입니다.
    queues: string[];
  };
  scheduler: {
    enabled: boolean;
    deduplicate: boolean;
  };
  workerOptions: {
    usePubSub: boolean;
    listenDelay: number;
  };
};

export type ResolveWorkflowRuntimeOptionsContext = {
  env?: NodeJS.ProcessEnv;
  // 역할을 어디에서도 지정하지 않았을 때 쓰는 기본값 (서버는 daemon 여부, startTasks는 true)
  defaultEnabled: boolean;
  cpuCount?: number;
};

export const WORKFLOW_ENV_KEYS = {
  workerEnabled: "SONAMU_WORKER_ENABLED",
  workerQueues: "SONAMU_WORKER_QUEUES",
  schedulerEnabled: "SONAMU_SCHEDULER_ENABLED",
} as const;

const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);
const FALSE_VALUES = new Set(["false", "0", "no", "off"]);

/**
 * 불리언 환경변수를 해석합니다. 값이 없거나 빈 문자열이면 undefined를 돌려주고,
 * 알 수 없는 값이면 배포 설정 오류를 숨기지 않도록 예외를 던집니다.
 */
export function parseBooleanEnv(name: string, value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "") {
    return undefined;
  }
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }
  throw new Error(
    `${name} must be one of true/false/1/0/yes/no/on/off, received ${JSON.stringify(value)}`,
  );
}

/**
 * 쉼표로 구분한 큐 목록 환경변수를 해석합니다. 값이 없거나 빈 문자열이면 undefined입니다.
 */
export function parseQueueListEnv(name: string, value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  const queues = value.split(",").map((item) => item.trim());
  if (queues.some((queue) => queue === "")) {
    throw new Error(`${name} contains an empty queue name: ${JSON.stringify(value)}`);
  }
  return queues;
}

/** 큐 이름이 비어 있거나 앞뒤 공백을 포함하면 예외를 던집니다. */
export function assertValidQueueName(queue: string, label: string): void {
  if (queue === "" || queue.trim() !== queue) {
    throw new Error(`${label} must be a non-empty queue name without surrounding whitespace`);
  }
}

function assertConcurrency(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer, received ${String(value)}`);
  }
}

function defaultConcurrency(cpuCount: number): number {
  return Math.max(1, cpuCount - 1);
}

/**
 * tasks 설정과 환경변수를 합쳐 이 프로세스의 큐, worker, scheduler 옵션을 확정합니다.
 *
 * - worker.enabled: SONAMU_WORKER_ENABLED > tasks.worker.enabled > tasks.enableWorker > defaultEnabled
 * - worker.queues: SONAMU_WORKER_QUEUES > tasks.worker.queues > 정의된 모든 큐 (worker 비활성 시 무시)
 * - scheduler.enabled: SONAMU_SCHEDULER_ENABLED > tasks.scheduler.enabled > 확정된 worker.enabled
 * - default 큐 동시성: tasks.queues.default > workerOptions.concurrency > CPU 수 - 1 (최소 1)
 *
 * tasks 설정이 없으면 환경변수로 명시하지 않는 한 worker와 scheduler를 모두 끕니다.
 */
export function resolveWorkflowRuntimeOptions(
  tasks: WorkflowRuntimeConfigInput | undefined,
  context: ResolveWorkflowRuntimeOptionsContext,
): ResolvedWorkflowRuntimeOptions {
  const env = context.env ?? process.env;
  const cpuCount = context.cpuCount ?? os.cpus().length;

  const namespaceId = tasks?.namespaceId;
  // 앞뒤 공백을 잘라 쓰면 설정값과 실제 namespace가 달라지므로 큐 이름처럼 거부합니다.
  if (namespaceId !== undefined && (namespaceId === "" || namespaceId.trim() !== namespaceId)) {
    throw new Error(
      `tasks.namespaceId must be a non-empty string without surrounding whitespace, received ${JSON.stringify(namespaceId)}`,
    );
  }

  const legacyConcurrency = tasks?.workerOptions?.concurrency;
  if (legacyConcurrency !== undefined) {
    assertConcurrency(legacyConcurrency, "tasks.workerOptions.concurrency");
  }

  // 상속 속성(toString, __proto__ 등)이 큐로 취급되지 않도록 Map으로 모읍니다.
  const queueMap = new Map<string, WorkflowQueueOptions>();
  for (const [name, options] of Object.entries(tasks?.queues ?? {})) {
    assertValidQueueName(name, `tasks.queues key ${JSON.stringify(name)}`);
    assertConcurrency(options?.concurrency, `tasks.queues.${name}.concurrency`);
    queueMap.set(name, { concurrency: options.concurrency });
  }
  if (!queueMap.has(DEFAULT_WORKFLOW_QUEUE)) {
    // 큐 설정이 없는 기존 프로젝트는 workerOptions.concurrency를 default 큐에 그대로 씁니다.
    queueMap.set(DEFAULT_WORKFLOW_QUEUE, {
      concurrency: legacyConcurrency ?? defaultConcurrency(cpuCount),
    });
  }

  const envWorkerEnabled = parseBooleanEnv(
    WORKFLOW_ENV_KEYS.workerEnabled,
    env[WORKFLOW_ENV_KEYS.workerEnabled],
  );
  const envSchedulerEnabled = parseBooleanEnv(
    WORKFLOW_ENV_KEYS.schedulerEnabled,
    env[WORKFLOW_ENV_KEYS.schedulerEnabled],
  );

  // tasks 설정이 없는 프로젝트는 기존처럼 worker를 띄우지 않습니다.
  const configuredDefault = tasks ? context.defaultEnabled : false;
  const workerEnabled =
    envWorkerEnabled ?? tasks?.worker?.enabled ?? tasks?.enableWorker ?? configuredDefault;
  const schedulerEnabled = envSchedulerEnabled ?? tasks?.scheduler?.enabled ?? workerEnabled;

  let workerQueues: string[] = [];
  if (workerEnabled) {
    // worker가 꺼진 프로세스는 큐 목록 env를 읽지 않으므로 형식이 잘못되어도 무시합니다.
    const envWorkerQueues = parseQueueListEnv(
      WORKFLOW_ENV_KEYS.workerQueues,
      env[WORKFLOW_ENV_KEYS.workerQueues],
    );
    const source = envWorkerQueues
      ? WORKFLOW_ENV_KEYS.workerQueues
      : tasks?.worker?.queues
        ? "tasks.worker.queues"
        : null;
    const requested = envWorkerQueues ?? tasks?.worker?.queues ?? Array.from(queueMap.keys());
    if (requested.length === 0) {
      throw new Error(`${source ?? "worker queues"} must contain at least one queue`);
    }
    workerQueues = Array.from(new Set(requested));
    for (const queue of workerQueues) {
      assertValidQueueName(queue, `${source ?? "tasks.queues"} entry`);
      if (!queueMap.has(queue)) {
        throw new Error(
          `${source ?? "tasks.queues"} references undefined queue ${JSON.stringify(queue)}; define it in tasks.queues (defined: ${Array.from(queueMap.keys()).join(", ")})`,
        );
      }
    }
  }

  return {
    namespaceId,
    queues: Object.fromEntries(queueMap),
    worker: { enabled: workerEnabled, queues: workerQueues },
    scheduler: {
      enabled: schedulerEnabled,
      deduplicate: tasks?.scheduler?.deduplicate ?? true,
    },
    workerOptions: {
      usePubSub: tasks?.workerOptions?.usePubSub ?? true,
      listenDelay: tasks?.workerOptions?.listenDelay ?? 500,
    },
  };
}

/** 상속 속성을 제외하고 확정된 큐 목록에 정의된 큐인지 확인합니다. */
export function hasWorkflowQueue(
  queues: ResolvedWorkflowRuntimeOptions["queues"],
  queue: string,
): boolean {
  return Object.hasOwn(queues, queue);
}

/**
 * 정기 실행 회차를 식별하는 키를 만듭니다. 여러 스케줄러가 같은 회차를 등록해도
 * DB에서 한 건만 남도록 워크플로 이름, 스케줄 이름, 예정 실행 시각만 사용합니다.
 * 실행마다 바뀌는 id나 배포마다 바뀔 수 있는 version은 넣지 않습니다.
 */
export function createWorkflowScheduleKey(
  workflowName: string,
  scheduleName: string,
  scheduledAt: Date,
): string {
  return JSON.stringify([workflowName, scheduleName, scheduledAt.toISOString()]);
}
