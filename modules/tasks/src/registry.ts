import { type ClaimableWorkflow } from "./backend";
import { resolveQueueName } from "./core/queue";
import { type Workflow } from "./workflow";

type WorkflowsByVersion = Map<string | null, Workflow<unknown, unknown, unknown>>;

/**
 * 특정 시점의 레지스트리 복사본입니다. claim 조건과 실행 대상 조회에 같은 복사본을 써서
 * claim 직후 등록 해제나 재등록이 일어나도 claim한 실행을 처리할 수 있게 합니다.
 */
export class WorkflowRegistrySnapshot {
  /** claim에 넘길 이름과 버전 목록 */
  readonly workflows: readonly ClaimableWorkflow[];
  private readonly byName: ReadonlyMap<
    string,
    ReadonlyMap<string | null, Workflow<unknown, unknown, unknown>>
  >;

  constructor(
    byName: ReadonlyMap<string, ReadonlyMap<string | null, Workflow<unknown, unknown, unknown>>>,
  ) {
    this.byName = byName;
    const workflows: ClaimableWorkflow[] = [];
    for (const [name, versions] of byName) {
      for (const version of versions.keys()) {
        workflows.push(Object.freeze({ name, version }));
      }
    }
    this.workflows = Object.freeze(workflows);
  }

  /**
   * 복사본에서 워크플로를 정확한 이름과 버전으로 조회합니다.
   * @param name - 워크플로 이름
   * @param version - 워크플로 버전 (null은 버전 없음, 빈 문자열과 구분)
   * @returns 워크플로 또는 undefined
   */
  get(name: string, version: string | null): Workflow<unknown, unknown, unknown> | undefined {
    return this.byName.get(name)?.get(version);
  }
}

/**
 * A registry for storing and retrieving workflows by name and version.
 * Provides a centralized way to manage workflow registrations.
 */
export class WorkflowRegistry {
  // 구분자 문자열 대신 중첩 Map을 써서 이름과 버전 조합이 서로 충돌하지 않게 합니다.
  private readonly workflows = new Map<string, WorkflowsByVersion>();
  // 등록 상태가 바뀔 때만 새로 만드는 복사본 (유휴 폴링마다 복사하지 않기 위함)
  private cachedSnapshot: WorkflowRegistrySnapshot | null = null;

  /**
   * Register a workflow in the registry.
   * @param workflow - The workflow to register
   * @throws {Error} If a workflow with the same name and version is already registered
   * @throws {Error} If the workflow queue name is invalid
   */
  register(workflow: Workflow<unknown, unknown, unknown>): void {
    const name = workflow.spec.name;
    const version = workflow.spec.version ?? null;
    resolveQueueName(workflow.spec.queue);

    const versions: WorkflowsByVersion = this.workflows.get(name) ?? new Map();
    if (versions.has(version)) {
      const versionStr = version !== null ? ` (version: ${version})` : "";
      throw new Error(`Workflow "${name}"${versionStr} is already registered`);
    }
    versions.set(version, workflow);
    this.workflows.set(name, versions);
    this.cachedSnapshot = null;
  }

  /**
   * Get a workflow from the registry by name and version.
   * @param name - The workflow name
   * @param version - The workflow version (null for unversioned)
   * @returns The workflow if found, undefined otherwise
   */
  get(name: string, version: string | null): Workflow<unknown, unknown, unknown> | undefined {
    return this.workflows.get(name)?.get(version);
  }

  /**
   * Check whether a workflow is registered by name and version.
   * @param name - The workflow name
   * @param version - The workflow version (null for unversioned)
   * @returns True if registered
   */
  has(name: string, version: string | null): boolean {
    return this.workflows.get(name)?.has(version) ?? false;
  }

  /**
   * Remove a workflow from the registry by name and version.
   */
  remove(name: string, version: string | null): void {
    const versions = this.workflows.get(name);
    if (!versions?.delete(version)) return;
    if (versions.size === 0) {
      this.workflows.delete(name);
    }
    this.cachedSnapshot = null;
  }

  /**
   * 현재 등록 상태의 복사본을 돌려줍니다. 이후 등록이나 해제는 이미 돌려준 복사본에 반영되지 않습니다.
   * @returns 레지스트리 복사본
   */
  snapshot(): WorkflowRegistrySnapshot {
    if (!this.cachedSnapshot) {
      const copy = new Map<string, WorkflowsByVersion>();
      for (const [name, versions] of this.workflows) {
        copy.set(name, new Map(versions));
      }
      this.cachedSnapshot = new WorkflowRegistrySnapshot(copy);
    }
    return this.cachedSnapshot;
  }
}
