import { type SerializedError } from "./core/error";
import { type JsonValue } from "./core/json";
import { type SerializableRetryPolicy } from "./core/retry";
import { type StepAttempt, type StepAttemptContext, type StepKind } from "./core/step";
import { type WorkflowRun } from "./core/workflow";
import { type OnSubscribed } from "./database/pubsub";

export const DEFAULT_NAMESPACE_ID = "default";
/** 큐를 지정하지 않은 실행과 기존 실행 행이 속하는 큐 이름입니다. */
export const DEFAULT_QUEUE = "default";

/**
 * claimWorkflowRun()이 가져갈 수 있는 워크플로 이름과 버전의 정확한 쌍입니다.
 * version이 null이면 버전 없는 실행만 일치합니다.
 */
export interface ClaimableWorkflow {
  name: string;
  version: string | null;
}

/**
 * Backend is the interface for backend providers to implement.
 */
export interface Backend {
  /**
   * 실행 알림을 구독합니다.
   * 구독 해제 함수를 반환하는 백엔드는 이 콜백만 떼어내는 동기적이고 멱등인 함수를 돌려줍니다.
   * 해제를 지원하지 않는 기존 백엔드는 void를 반환할 수 있습니다.
   * @param callback - 알림을 받을 콜백
   * @returns 구독 해제 함수 또는 void
   */
  subscribe(callback: OnSubscribed): Promise<void | (() => void)>;
  publish(payload?: string): Promise<void>;

  // Workflow Runs
  createWorkflowRun(params: Readonly<CreateWorkflowRunParams>): Promise<WorkflowRun>;
  getWorkflowRun(params: Readonly<GetWorkflowRunParams>): Promise<WorkflowRun | null>;
  listWorkflowRuns(
    params: Readonly<ListWorkflowRunsParams>,
  ): Promise<PaginatedResponse<WorkflowRun>>;
  claimWorkflowRun(params: Readonly<ClaimWorkflowRunParams>): Promise<WorkflowRun | null>;
  extendWorkflowRunLease(params: Readonly<ExtendWorkflowRunLeaseParams>): Promise<WorkflowRun>;
  sleepWorkflowRun(params: Readonly<SleepWorkflowRunParams>): Promise<WorkflowRun>;
  completeWorkflowRun(params: Readonly<CompleteWorkflowRunParams>): Promise<WorkflowRun>;
  failWorkflowRun(params: Readonly<FailWorkflowRunParams>): Promise<WorkflowRun>;
  cancelWorkflowRun(params: Readonly<CancelWorkflowRunParams>): Promise<WorkflowRun>;
  pauseWorkflowRun(params: Readonly<PauseWorkflowRunParams>): Promise<WorkflowRun>;
  resumeWorkflowRun(params: Readonly<ResumeWorkflowRunParams>): Promise<WorkflowRun>;

  // Step Attempts
  createStepAttempt(params: Readonly<CreateStepAttemptParams>): Promise<StepAttempt>;
  getStepAttempt(params: Readonly<GetStepAttemptParams>): Promise<StepAttempt | null>;
  listStepAttempts(
    params: Readonly<ListStepAttemptsParams>,
  ): Promise<PaginatedResponse<StepAttempt>>;
  completeStepAttempt(params: Readonly<CompleteStepAttemptParams>): Promise<StepAttempt | null>;
  failStepAttempt(params: Readonly<FailStepAttemptParams>): Promise<StepAttempt | null>;
}

export interface CreateWorkflowRunParams {
  workflowName: string;
  version: string | null;
  idempotencyKey: string | null;
  config: JsonValue;
  context: JsonValue | null;
  input: JsonValue | null;
  availableAt: Date | null; // null = immediately
  deadlineAt: Date | null; // null = no deadline
  retryPolicy?: SerializableRetryPolicy;
  /** 실행을 소비할 큐입니다. 생략하면 DEFAULT_QUEUE를 사용합니다. */
  queue?: string;
  /**
   * 정기 실행 회차의 중복 방지 키입니다. 같은 namespace에서 같은 키로 다시 생성하면
   * 새 행을 만들지 않고 기존 행을 반환합니다. 수동 실행에는 지정하지 않습니다.
   */
  scheduleKey?: string;
}

export interface GetWorkflowRunParams {
  workflowRunId: string;
}

export interface ListWorkflowRunsParams extends PaginationOptions {
  status?: string[];
  workflowName?: string;
  queue?: string;
  createdAfter?: Date;
  createdBefore?: Date;
}

export interface ClaimWorkflowRunParams {
  workerId: string;
  leaseDurationMs: number;
  /** 가져올 큐입니다. 생략하면 DEFAULT_QUEUE만 가져옵니다. */
  queue?: string;
  /**
   * 가져올 수 있는 워크플로 쌍입니다. 생략하면 제한하지 않고, 빈 배열이면 아무것도 가져오지 않습니다.
   */
  workflows?: readonly ClaimableWorkflow[];
}

export interface ExtendWorkflowRunLeaseParams {
  workflowRunId: string;
  workerId: string;
  leaseDurationMs: number;
}

export interface SleepWorkflowRunParams {
  workflowRunId: string;
  workerId: string;
  availableAt: Date;
}

export interface CompleteWorkflowRunParams {
  workflowRunId: string;
  workerId: string;
  output: JsonValue | null;
}

export interface FailWorkflowRunParams {
  workflowRunId: string;
  workerId: string;
  error: SerializedError;
  forceComplete?: boolean;
  customDelayMs?: number;
}

export interface CancelWorkflowRunParams {
  workflowRunId: string;
}

export interface PauseWorkflowRunParams {
  workflowRunId: string;
}

export interface ResumeWorkflowRunParams {
  workflowRunId: string;
}

export interface CreateStepAttemptParams {
  workflowRunId: string;
  workerId: string;
  stepName: string;
  kind: StepKind;
  config: JsonValue;
  context: StepAttemptContext | null;
}

export interface GetStepAttemptParams {
  stepAttemptId: string;
}

export interface ListStepAttemptsParams extends PaginationOptions {
  workflowRunId: string;
}

export interface CompleteStepAttemptParams {
  workflowRunId: string;
  stepAttemptId: string;
  workerId: string;
  output: JsonValue | null;
}

export interface FailStepAttemptParams {
  workflowRunId: string;
  stepAttemptId: string;
  workerId: string;
  error: SerializedError;
}

export interface PaginationOptions {
  limit?: number;
  after?: string;
  before?: string;
  order?: "asc" | "desc";
}

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    next: string | null;
    prev: string | null;
  };
}
