import { EventEmitter } from "events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Result } from "../core/result";
import { PostgresPubSub, RECONNECT_BASE_DELAY_MS } from "./pubsub";
import { type RawConnectionSource } from "./pubsub";

// pg.Client 대신 쓰는 가짜 연결입니다. 실제 pg@8은 끊김을 "end" 이벤트로 알립니다.
class FakeConnection extends EventEmitter {
  queries: string[] = [];
  queryImpl: (command: string) => Promise<object> = async () => ({});

  query(command: string) {
    this.queries.push(command);
    return this.queryImpl(command);
  }

  get attached() {
    return (
      this.listenerCount("end") + this.listenerCount("notification") + this.listenerCount("error")
    );
  }

  notify(channel: string, payload?: string) {
    this.emit("notification", { channel, payload });
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeKnex() {
  const acquireRawConnection = vi.fn<() => Promise<FakeConnection>>();
  const destroyRawConnection = vi.fn<(connection: FakeConnection) => Promise<void>>(
    async () => undefined,
  );
  const knex: RawConnectionSource = { client: { acquireRawConnection, destroyRawConnection } };
  return { knex, acquireRawConnection, destroyRawConnection };
}

async function flush() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

describe("PostgresPubSub 연결 수명주기", () => {
  const unhandled: unknown[] = [];
  const onUnhandled: NodeJS.UnhandledRejectionListener = (reason) => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });

  afterEach(async () => {
    await flush();
    process.off("unhandledRejection", onUnhandled);
    vi.useRealTimers();
    expect(unhandled).toEqual([]);
  });

  it("예상치 못한 end 이벤트 후 재연결하고 기존 채널을 다시 LISTEN한다", async () => {
    const { knex, acquireRawConnection } = createFakeKnex();
    const first = new FakeConnection();
    const second = new FakeConnection();
    acquireRawConnection.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const pubsub = await PostgresPubSub.create(knex);
    const results: Result<string | null>[] = [];
    pubsub.listenEvent("new_tasks", (result) => {
      results.push(result);
    });
    expect(first.queries).toEqual(["LISTEN new_tasks"]);

    first.emit("end");
    expect(first.attached).toBe(0);
    expect(acquireRawConnection).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    expect(acquireRawConnection).toHaveBeenCalledTimes(2);
    expect(second.queries).toEqual(["LISTEN new_tasks"]);

    second.notify("new_tasks", "payload");
    await flush();
    expect(results).toStrictEqual([{ ok: true, value: "payload" }]);
    expect(vi.getTimerCount()).toBe(0);

    await pubsub.destroy();
  });

  it("재연결이 실패하면 처리되지 않은 rejection 없이 백오프 후 다시 시도한다", async () => {
    const { knex, acquireRawConnection, destroyRawConnection } = createFakeKnex();
    const first = new FakeConnection();
    const recovered = new FakeConnection();
    acquireRawConnection
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("connect failed"))
      .mockResolvedValueOnce(recovered);

    const pubsub = await PostgresPubSub.create(knex);
    pubsub.listenEvent("new_tasks", () => {});
    first.emit("end");

    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    expect(acquireRawConnection).toHaveBeenCalledTimes(2);
    // 두 번째 시도는 두 배로 기다립니다.
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    expect(acquireRawConnection).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    expect(acquireRawConnection).toHaveBeenCalledTimes(3);
    expect(recovered.queries).toEqual(["LISTEN new_tasks"]);
    expect(vi.getTimerCount()).toBe(0);

    await pubsub.destroy();
    expect(destroyRawConnection).toHaveBeenCalledTimes(1);
    expect(destroyRawConnection).toHaveBeenCalledWith(recovered);
  });

  it("재연결 중 LISTEN이 실패하면 그 연결을 닫고 다시 시도한다", async () => {
    const { knex, acquireRawConnection, destroyRawConnection } = createFakeKnex();
    const first = new FakeConnection();
    const broken = new FakeConnection();
    broken.queryImpl = async () => {
      throw new Error("listen failed");
    };
    const recovered = new FakeConnection();
    acquireRawConnection
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(recovered);

    const pubsub = await PostgresPubSub.create(knex);
    pubsub.listenEvent("new_tasks", () => {});
    first.emit("end");

    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    expect(destroyRawConnection).toHaveBeenCalledWith(broken);
    expect(broken.attached).toBe(0);

    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS * 2);
    expect(recovered.queries).toEqual(["LISTEN new_tasks"]);
    expect(recovered.attached).toBe(3);

    await pubsub.destroy();
  });

  it("새 채널 LISTEN이 비동기로 실패하면 연결을 버리고 모든 채널을 다시 LISTEN한다", async () => {
    const { knex, acquireRawConnection, destroyRawConnection } = createFakeKnex();
    const first = new FakeConnection();
    first.queryImpl = async (command) => {
      if (command === "LISTEN other") {
        throw new Error("listen failed");
      }
      return {};
    };
    const second = new FakeConnection();
    acquireRawConnection.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const pubsub = await PostgresPubSub.create(knex);
    pubsub.listenEvent("new_tasks", () => {});
    pubsub.listenEvent("other", () => {});
    await flush();
    expect(destroyRawConnection).toHaveBeenCalledWith(first);
    expect(first.attached).toBe(0);

    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    expect(second.queries.sort()).toEqual(["LISTEN new_tasks", "LISTEN other"]);

    await pubsub.destroy();
  });

  it("초기 연결에 실패하면 reject하고 타이머나 연결을 남기지 않는다", async () => {
    const { knex, acquireRawConnection } = createFakeKnex();
    acquireRawConnection.mockRejectedValueOnce(new Error("connect failed"));

    await expect(PostgresPubSub.create(knex)).rejects.toThrow("connect failed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("해제 함수는 동기적이고 멱등이며 자기 등록만 떼어내고 UNLISTEN하지 않는다", async () => {
    const { knex, acquireRawConnection } = createFakeKnex();
    const connection = new FakeConnection();
    acquireRawConnection.mockResolvedValueOnce(connection);
    const pubsub = await PostgresPubSub.create(knex);

    const shared: Result<string | null>[] = [];
    const sharedCallback = (result: Result<string | null>) => {
      shared.push(result);
    };
    const other: Result<string | null>[] = [];
    const disposeFirst = pubsub.listenEvent("new_tasks", sharedCallback);
    const disposeSecond = pubsub.listenEvent("new_tasks", sharedCallback);
    const disposeOther = pubsub.listenEvent("new_tasks", (result) => {
      other.push(result);
    });

    connection.notify("new_tasks", "a");
    await flush();
    // 같은 콜백은 두 번 등록해도 한 번만 호출됩니다.
    expect(shared).toHaveLength(1);

    expect(disposeFirst()).toBeUndefined();
    disposeFirst();
    connection.notify("new_tasks", "b");
    await flush();
    // 첫 해제 함수를 여러 번 불러도 두 번째 등록은 남아 있습니다.
    expect(shared).toHaveLength(2);

    disposeSecond();
    disposeOther();
    connection.notify("new_tasks", "c");
    await flush();
    expect(shared).toHaveLength(2);
    expect(other).toHaveLength(2);
    expect(connection.queries).toEqual(["LISTEN new_tasks"]);

    await pubsub.destroy();
    // destroy 이후의 해제와 등록도 안전합니다.
    disposeOther();
    pubsub.listenEvent("new_tasks", sharedCallback)();
  });

  it("콜백이 동기 throw하거나 reject해도 다른 콜백에 전달되고 rejection이 새지 않는다", async () => {
    const { knex, acquireRawConnection } = createFakeKnex();
    const connection = new FakeConnection();
    acquireRawConnection.mockResolvedValueOnce(connection);
    const pubsub = await PostgresPubSub.create(knex);

    const received: Result<string | null>[] = [];
    pubsub.listenEvent("new_tasks", () => {
      throw new Error("sync failure");
    });
    pubsub.listenEvent("new_tasks", async () => {
      throw new Error("async failure");
    });
    pubsub.listenEvent("new_tasks", (result) => {
      received.push(result);
    });

    connection.notify("new_tasks", "");
    connection.emit("error", new Error("socket error"));
    await flush();
    expect(received[0]).toStrictEqual({ ok: true, value: null });
    expect(received[1]?.ok).toBe(false);

    await pubsub.destroy();
  });

  it("동시에 destroy를 호출해도 연결을 한 번만 닫는다", async () => {
    const { knex, acquireRawConnection, destroyRawConnection } = createFakeKnex();
    const connection = new FakeConnection();
    acquireRawConnection.mockResolvedValueOnce(connection);
    const closing = deferred<void>();
    destroyRawConnection.mockReturnValueOnce(closing.promise);
    const pubsub = await PostgresPubSub.create(knex);

    const first = pubsub.destroy();
    const second = pubsub.destroy();
    expect(second).toBe(first);
    expect(pubsub.destroyed).toBe(true);
    expect(connection.attached).toBe(0);

    closing.resolve();
    await Promise.all([first, second, pubsub.destroy()]);
    expect(destroyRawConnection).toHaveBeenCalledTimes(1);
  });

  it("LISTEN 실패로 이미 닫는 중인 연결도 destroy가 기다리고 다시 닫지 않는다", async () => {
    const { knex, acquireRawConnection, destroyRawConnection } = createFakeKnex();
    const connection = new FakeConnection();
    connection.queryImpl = async () => {
      throw new Error("listen failed");
    };
    acquireRawConnection.mockResolvedValueOnce(connection);
    const closing = deferred<void>();
    destroyRawConnection.mockReturnValueOnce(closing.promise);
    const pubsub = await PostgresPubSub.create(knex);

    pubsub.listenEvent("new_tasks", () => {});
    await flush();
    expect(destroyRawConnection).toHaveBeenCalledTimes(1);

    let destroyed = false;
    const destroying = pubsub.destroy().then(() => {
      destroyed = true;
    });
    await flush();
    expect(destroyed).toBe(false);

    closing.resolve();
    await destroying;
    expect(destroyRawConnection).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("기존 연결을 닫는 중에 끝난 재연결은 연결과 리스너를 남기지 않는다", async () => {
    const { knex, acquireRawConnection, destroyRawConnection } = createFakeKnex();
    const first = new FakeConnection();
    const second = new FakeConnection();
    const reconnecting = deferred<FakeConnection>();
    acquireRawConnection
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
      .mockReturnValueOnce(reconnecting.promise);
    const pubsub = await PostgresPubSub.create(knex);
    pubsub.listenEvent("new_tasks", () => {});

    // 첫 연결이 끊긴 뒤 재연결한 두 번째 연결을 닫는 동안 또 재연결이 진행 중인 상황입니다.
    first.emit("end");
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    second.emit("end");
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    expect(acquireRawConnection).toHaveBeenCalledTimes(3);

    const late = new FakeConnection();
    let destroyed = false;
    const destroying = pubsub.destroy().then(() => {
      destroyed = true;
    });
    await flush();
    // destroy는 진행 중인 연결 시도의 정리를 기다립니다.
    expect(destroyed).toBe(false);

    reconnecting.resolve(late);
    await destroying;
    expect(late.attached).toBe(0);
    expect(late.queries).toEqual([]);
    expect(destroyRawConnection).toHaveBeenCalledWith(late);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("재연결 대기 중에 destroy하면 타이머를 취소하고 이후 end 이벤트도 무시한다", async () => {
    const { knex, acquireRawConnection } = createFakeKnex();
    const connection = new FakeConnection();
    acquireRawConnection.mockResolvedValueOnce(connection);
    const pubsub = await PostgresPubSub.create(knex);

    connection.emit("end");
    expect(vi.getTimerCount()).toBe(1);
    await pubsub.destroy();
    expect(vi.getTimerCount()).toBe(0);

    connection.emit("end");
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS * 10);
    expect(acquireRawConnection).toHaveBeenCalledTimes(1);
  });

  it("연결 시도 중 실패해도 destroy가 reject되지 않는다", async () => {
    const { knex, acquireRawConnection } = createFakeKnex();
    const first = new FakeConnection();
    const reconnecting = deferred<FakeConnection>();
    acquireRawConnection.mockResolvedValueOnce(first).mockReturnValueOnce(reconnecting.promise);
    const pubsub = await PostgresPubSub.create(knex);

    first.emit("end");
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
    const destroying = pubsub.destroy();
    reconnecting.reject(new Error("connect failed"));
    await expect(destroying).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
