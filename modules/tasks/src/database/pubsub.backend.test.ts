import { EventEmitter } from "events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenWorkflow } from "../client";
import { BackendPostgres } from "./backend";
import { PostgresPubSub } from "./pubsub";
import { type RawConnectionSource } from "./pubsub";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// DB 없이 BackendPostgres의 구독과 종료 순서만 검증합니다. knex는 쿼리 전까지 연결하지 않습니다.
function createBackend() {
  return new BackendPostgres({ client: "pg", connection: {} }, { runMigrations: false });
}

// 가짜 raw 연결을 쓰는 실제 PostgresPubSub을 만들고 destroy 호출을 관찰합니다.
async function createPubSub() {
  class FakeConnection extends EventEmitter {
    async query() {
      return {};
    }
  }
  const source: RawConnectionSource = {
    client: {
      acquireRawConnection: async () => new FakeConnection(),
      destroyRawConnection: async () => undefined,
    },
  };
  const pubsub = await PostgresPubSub.create(source);
  const destroy = vi.spyOn(pubsub, "destroy");
  const listenEvent = vi.spyOn(pubsub, "listenEvent");
  return { pubsub, destroy, listenEvent };
}

describe("BackendPostgres 구독 수명주기", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("subscribe는 등록한 콜백만 떼어내는 해제 함수를 돌려주고 연결은 공유한다", async () => {
    const { pubsub, listenEvent } = await createPubSub();
    const create = vi.spyOn(PostgresPubSub, "create").mockResolvedValue(pubsub);
    const backend = createBackend();
    await backend.initialize();

    const [first, second] = await Promise.all([
      backend.subscribe(() => {}),
      backend.subscribe(() => {}),
    ]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(listenEvent).toHaveBeenCalledTimes(2);
    expect(first).toBeTypeOf("function");
    expect(second).toBeTypeOf("function");
    expect(first).not.toBe(second);

    await backend.stop();
  });

  it("동시에 stop을 호출해도 pubsub과 knex를 한 번만 닫는다", async () => {
    const { pubsub, destroy } = await createPubSub();
    vi.spyOn(PostgresPubSub, "create").mockResolvedValue(pubsub);
    const backend = createBackend();
    await backend.initialize();
    await backend.subscribe(() => {});
    // 테스트에서 private knex 인스턴스의 종료 횟수만 관찰합니다.
    const knexDestroy = vi.spyOn(backend["knex"], "destroy");

    const first = backend.stop();
    const second = backend.stop();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(knexDestroy).toHaveBeenCalledTimes(1);
  });

  it("연결 중에 stop하면 만들어진 pubsub을 정리하고 subscribe는 아무 일도 하지 않는 해제 함수를 돌려준다", async () => {
    const { pubsub, destroy, listenEvent } = await createPubSub();
    const pending = deferred<PostgresPubSub>();
    const create = vi.spyOn(PostgresPubSub, "create").mockReturnValue(pending.promise);
    const backend = createBackend();
    await backend.initialize();

    const subscribing = backend.subscribe(() => {});
    const stopping = backend.stop();
    // 종료 중에는 새 연결을 만들지 않습니다.
    const duringStop = await backend.subscribe(() => {});
    expect(duringStop).toBeTypeOf("function");
    expect(duringStop?.()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);

    pending.resolve(pubsub);
    await stopping;
    const canceled = await subscribing;
    expect(canceled).toBeTypeOf("function");
    canceled?.();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(listenEvent).not.toHaveBeenCalled();
  });

  it("stop 이후 pubsub 연결이 실패해도 subscribe는 reject하지 않고 해제 함수를 돌려준다", async () => {
    const pending = deferred<PostgresPubSub>();
    vi.spyOn(PostgresPubSub, "create").mockReturnValue(pending.promise);
    const backend = createBackend();
    await backend.initialize();

    const subscribing = backend.subscribe(() => {});
    const stopping = backend.stop();
    pending.reject(new Error("connect failed"));
    await stopping;
    await expect(subscribing).resolves.toBeTypeOf("function");
  });

  it("연결 준비가 stop으로 취소된 뒤 backend와 같은 워커를 다시 시작하면 새로 구독한다", async () => {
    const first = await createPubSub();
    const second = await createPubSub();
    const pending = deferred<PostgresPubSub>();
    const create = vi
      .spyOn(PostgresPubSub, "create")
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(second.pubsub);
    const backend = createBackend();
    // 폴링은 DB 없이 빈 결과만 돌려줍니다.
    vi.spyOn(backend, "claimWorkflowRun").mockResolvedValue(null);
    await backend.initialize();
    const worker = new OpenWorkflow({ backend }).newWorker({ usePubSub: true });

    await worker.start();
    expect(create).toHaveBeenCalledTimes(1);
    await worker.stop();
    const stopping = backend.stop();
    pending.resolve(first.pubsub);
    await stopping;
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(first.listenEvent).not.toHaveBeenCalled();

    await backend.initialize();
    await worker.start();
    await vi.waitFor(() => {
      expect(second.listenEvent).toHaveBeenCalledTimes(1);
    });
    expect(create).toHaveBeenCalledTimes(2);

    await worker.stop();
    await backend.stop();
    expect(second.destroy).toHaveBeenCalledTimes(1);
  });

  it("pubsub 연결이 실패하면 다음 subscribe가 다시 연결한다", async () => {
    const { pubsub } = await createPubSub();
    vi.spyOn(PostgresPubSub, "create")
      .mockRejectedValueOnce(new Error("connect failed"))
      .mockResolvedValueOnce(pubsub);
    const backend = createBackend();
    await backend.initialize();

    await expect(backend.subscribe(() => {})).rejects.toThrow("connect failed");
    await expect(backend.subscribe(() => {})).resolves.toBeTypeOf("function");
    await backend.stop();
  });
});
