import { type RetryPolicy } from "./core/retry";
import { type StandardSchemaV1 } from "./core/schema";
import { type WorkflowFunction } from "./execution";

export interface WorkflowSpec<Input, Output, RawInput> {
  /** The name of the workflow. */
  readonly name: string;
  /** The version of the workflow. */
  readonly version?: string;
  /**
   * 실행을 배정할 큐 이름입니다. 지정하지 않으면 "default" 큐를 사용합니다.
   * 실행 행은 생성 시점의 큐를 유지하므로 재시도나 sleep 복귀 후에도 같은 큐에서 처리됩니다.
   */
  readonly queue?: string;
  /** The schema used to validate inputs. */
  readonly schema?: StandardSchemaV1<RawInput, Input>;
  /** The retry policy for the workflow. */
  readonly retryPolicy?: RetryPolicy;
  /** Phantom type carrier - won't exist at runtime. */
  readonly __types?: {
    output: Output;
  };
}

/**
 * Define a workflow spec.
 * @param spec - The workflow spec
 * @returns The workflow spec
 */
export function defineWorkflowSpec<Input, Output = unknown, RawInput = Input>(
  spec: WorkflowSpec<Input, Output, RawInput>,
): WorkflowSpec<Input, Output, RawInput> {
  return spec;
}

/**
 * A workflow spec and implementation.
 */
export interface Workflow<Input, Output, RawInput> {
  /** The workflow spec. */
  readonly spec: WorkflowSpec<Input, Output, RawInput>;
  /** The workflow implementation function. */
  readonly fn: WorkflowFunction<Input, Output>;
}

/**
 * Define a workflow.
 * @param spec - The workflow spec
 * @param fn - The workflow implementation function
 * @returns The workflow
 */
// Handles:
// - `defineWorkflow(spec, fn)` (0 generics)
// - `defineWorkflow<Input, Output>(spec, fn)` (2 generics)
export function defineWorkflow<Input, Output, RawInput = Input>(
  spec: WorkflowSpec<Input, Output, RawInput>,
  fn: WorkflowFunction<Input, Output>,
): Workflow<Input, Output, RawInput>;

/**
 * Define a workflow.
 * @param spec - The workflow spec
 * @param fn - The workflow implementation function
 * @returns The workflow
 */
// Handles:
// - `defineWorkflow<Input>(spec, fn)` (1 generic)
export function defineWorkflow<
  Input,
  WorkflowFn extends WorkflowFunction<Input, unknown> = WorkflowFunction<Input, unknown>,
  RawInput = Input,
>(
  spec: WorkflowSpec<Input, Awaited<ReturnType<WorkflowFn>>, RawInput>,
  fn: WorkflowFn,
): Workflow<Input, Awaited<ReturnType<WorkflowFn>>, RawInput>;

/**
 * Define a workflow.
 * @internal
 * @param spec - The workflow spec
 * @param fn - The workflow implementation function
 * @returns The workflow
 */
export function defineWorkflow<Input, Output, RawInput>(
  spec: WorkflowSpec<Input, Output, RawInput>,
  fn: WorkflowFunction<Input, Output>,
): Workflow<Input, Output, RawInput> {
  return {
    spec,
    fn,
  };
}
