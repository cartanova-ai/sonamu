import { describe, expect, test } from "vitest";

import { WorkflowRegistry } from "./registry";
import { defineWorkflow } from "./workflow";

describe("WorkflowRegistry", () => {
  describe("register", () => {
    test("registers a workflow without version", () => {
      const registry = new WorkflowRegistry();
      const workflow = createMockWorkflow("my-workflow");

      registry.register(workflow);

      expect(registry.get("my-workflow", null)).toBe(workflow);
    });

    test("registers a workflow with version", () => {
      const registry = new WorkflowRegistry();
      const workflow = createMockWorkflow("my-workflow", "v1");

      registry.register(workflow);

      expect(registry.get("my-workflow", "v1")).toBe(workflow);
    });

    test("registers multiple versions of the same workflow", () => {
      const registry = new WorkflowRegistry();
      const v1 = createMockWorkflow("my-workflow", "v1");
      const v2 = createMockWorkflow("my-workflow", "v2");

      registry.register(v1);
      registry.register(v2);

      expect(registry.get("my-workflow", "v1")).toBe(v1);
      expect(registry.get("my-workflow", "v2")).toBe(v2);
    });

    test("registers different workflows with same version", () => {
      const registry = new WorkflowRegistry();
      const workflow1 = createMockWorkflow("workflow-a", "v1");
      const workflow2 = createMockWorkflow("workflow-b", "v1");

      registry.register(workflow1);
      registry.register(workflow2);

      expect(registry.get("workflow-a", "v1")).toBe(workflow1);
      expect(registry.get("workflow-b", "v1")).toBe(workflow2);
    });

    test("throws when registering duplicate unversioned workflow", () => {
      const registry = new WorkflowRegistry();
      registry.register(createMockWorkflow("my-workflow"));

      expect(() => {
        registry.register(createMockWorkflow("my-workflow"));
      }).toThrow('Workflow "my-workflow" is already registered');
    });

    test("throws when registering duplicate versioned workflow", () => {
      const registry = new WorkflowRegistry();
      registry.register(createMockWorkflow("my-workflow", "v1"));

      expect(() => {
        registry.register(createMockWorkflow("my-workflow", "v1"));
      }).toThrow('Workflow "my-workflow" (version: v1) is already registered');
    });

    test("allows same name with different versions", () => {
      const registry = new WorkflowRegistry();
      const versioned = createMockWorkflow("my-workflow", "v1");
      const unversioned = createMockWorkflow("my-workflow");

      registry.register(versioned);
      registry.register(unversioned);

      expect(registry.get("my-workflow", "v1")).toBe(versioned);
      expect(registry.get("my-workflow", null)).toBe(unversioned);
    });
  });

  describe("get", () => {
    test("returns undefined for non-existent workflow", () => {
      const registry = new WorkflowRegistry();

      expect(registry.get("non-existent", null)).toBeUndefined();
    });

    test("returns undefined for wrong version", () => {
      const registry = new WorkflowRegistry();
      registry.register(createMockWorkflow("my-workflow", "v1"));

      expect(registry.get("my-workflow", "v2")).toBeUndefined();
      expect(registry.get("my-workflow", null)).toBeUndefined();
    });

    test("returns undefined for versioned lookup on unversioned workflow", () => {
      const registry = new WorkflowRegistry();
      registry.register(createMockWorkflow("my-workflow"));

      expect(registry.get("my-workflow", "v1")).toBeUndefined();
    });

    test("returns the registered workflow", () => {
      const registry = new WorkflowRegistry();
      const workflow = createMockWorkflow("my-workflow");
      registry.register(workflow);

      expect(registry.get("my-workflow", null)).toBe(workflow);
    });
  });

  describe("정확한 이름과 버전 구분", () => {
    test("구분자가 들어간 이름과 버전 조합이 서로 충돌하지 않는다", () => {
      const registry = new WorkflowRegistry();
      const atName = createMockWorkflow("a@b");
      const versioned = createMockWorkflow("a", "b");

      registry.register(atName);
      registry.register(versioned);

      expect(registry.get("a@b", null)).toBe(atName);
      expect(registry.get("a", "b")).toBe(versioned);
      expect(registry.get("a", null)).toBeUndefined();
    });

    test("빈 문자열 버전은 버전 없음(null)과 다른 쌍으로 취급한다", () => {
      const registry = new WorkflowRegistry();
      const emptyVersion = defineWorkflow({ name: "empty-version", version: "" }, async () => {});
      const unversioned = createMockWorkflow("empty-version");

      registry.register(emptyVersion);
      registry.register(unversioned);

      expect(registry.get("empty-version", "")).toBe(emptyVersion);
      expect(registry.get("empty-version", null)).toBe(unversioned);
      expect(registry.snapshot().workflows).toEqual([
        { name: "empty-version", version: "" },
        { name: "empty-version", version: null },
      ]);
    });

    test("잘못된 큐 이름은 등록 시점에 거부한다", () => {
      const registry = new WorkflowRegistry();

      expect(() =>
        registry.register(defineWorkflow({ name: "bad-queue", queue: "" }, async () => {})),
      ).toThrow("Invalid workflow queue name");
      expect(() =>
        registry.register(defineWorkflow({ name: "bad-queue", queue: " ai" }, async () => {})),
      ).toThrow("Invalid workflow queue name");
      expect(registry.has("bad-queue", null)).toBe(false);
    });
  });

  describe("snapshot", () => {
    test("등록 변경이 없으면 같은 복사본을 재사용한다", () => {
      const registry = new WorkflowRegistry();
      registry.register(createMockWorkflow("cached"));

      expect(registry.snapshot()).toBe(registry.snapshot());
    });

    test("이후의 등록 해제나 재등록이 기존 복사본에 반영되지 않는다", () => {
      const registry = new WorkflowRegistry();
      const original = createMockWorkflow("hmr", "v1");
      registry.register(original);
      const snapshot = registry.snapshot();

      registry.remove("hmr", "v1");
      const replaced = createMockWorkflow("hmr", "v1");
      registry.register(replaced);

      expect(snapshot.get("hmr", "v1")).toBe(original);
      expect(snapshot.workflows).toEqual([{ name: "hmr", version: "v1" }]);
      expect(registry.snapshot()).not.toBe(snapshot);
      expect(registry.snapshot().get("hmr", "v1")).toBe(replaced);
    });

    test("없는 워크플로를 해제해도 복사본을 무효화하지 않는다", () => {
      const registry = new WorkflowRegistry();
      registry.register(createMockWorkflow("kept"));
      const snapshot = registry.snapshot();

      registry.remove("missing", null);

      expect(registry.snapshot()).toBe(snapshot);
    });
  });
});

function createMockWorkflow(name: string, version?: string) {
  return defineWorkflow(
    {
      name,
      ...(version && { version }),
    },
    async () => {
      // no-op
    },
  );
}
