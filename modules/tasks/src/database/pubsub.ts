import { getLogger } from "@logtape/logtape";

import { err, ok } from "../core/result";
import { type Result } from "../core/result";

export type OnSubscribed = (result: Result<string | null>) => void | Promise<void>;

interface PostgresNotification {
  channel: string;
  payload?: string | null;
}

// pg.Client는 연결이 끊기면 "close"가 아니라 "end"를 발생시킵니다.
interface PostgresConnection {
  on(event: "end", listener: () => void): void;
  on(event: "notification", listener: (message: PostgresNotification) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  off(event: "end", listener: () => void): void;
  off(event: "notification", listener: (message: PostgresNotification) => void): void;
  off(event: "error", listener: (error: Error) => void): void;
  query(command: string): Promise<object>;
}

// knex의 Knex 인스턴스가 이 형태를 만족하며, 테스트에서는 가짜 연결을 넘길 수 있습니다.
export interface RawConnectionSource {
  client: {
    acquireRawConnection(): Promise<PostgresConnection>;
    destroyRawConnection(connection: PostgresConnection): Promise<void>;
  };
}

export const RECONNECT_BASE_DELAY_MS = 1_000;
export const RECONNECT_MAX_DELAY_MS = 30_000;

const logger = getLogger(["sonamu", "internal", "tasks"]);

export class PostgresPubSub {
  private isDestroyed = false;
  private destroyPromise: Promise<void> | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private connection: PostgresConnection | null = null;
  private detachConnection: (() => void) | null = null;
  // 같은 연결을 두 번 닫지 않고 destroy()가 진행 중인 종료까지 기다리도록 연결별 종료 Promise를 보관합니다.
  private readonly closing = new Map<PostgresConnection, Promise<void>>();
  // 같은 콜백을 여러 번 등록해도 알림은 한 번만 보내고, 등록마다 받은 해제 함수가 한 번씩만 차감합니다.
  private readonly listeners = new Map<string, Map<OnSubscribed, number>>();

  private constructor(private readonly knex: RawConnectionSource) {}

  get destroyed() {
    return this.isDestroyed;
  }

  /**
   * LISTEN 전용 raw 연결을 얻고 등록된 모든 채널을 LISTEN합니다.
   * 이미 연결 중이면 진행 중인 시도를 공유하고, 실패하면 연결을 남기지 않고 reject합니다.
   */
  connect(): Promise<void> {
    if (this.isDestroyed || this.connection) {
      return Promise.resolve();
    }
    if (!this.connectPromise) {
      this.connectPromise = this.openConnection().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  /**
   * 재연결 타이머를 취소하고 현재 연결과 진행 중인 연결 시도를 모두 정리합니다.
   * knex 인스턴스는 닫지 않으며, 동시에 여러 번 호출해도 같은 Promise를 돌려줍니다.
   */
  destroy(): Promise<void> {
    if (!this.destroyPromise) {
      // 연결을 닫는 동안 재연결이 끼어들지 않도록 먼저 destroyed로 표시합니다.
      this.isDestroyed = true;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.listeners.clear();
      const connection = this.connection;
      const pending = this.connectPromise;
      this.destroyPromise = Promise.all([
        connection ? this.dropConnection(connection) : undefined,
        // 진행 중인 연결 시도는 destroyed를 확인하고 얻은 연결을 스스로 닫습니다.
        pending?.catch(() => undefined),
        // LISTEN 실패 등으로 이미 닫기 시작한 연결도 끝까지 기다립니다.
        ...this.closing.values(),
      ]).then(() => undefined);
    }
    return this.destroyPromise;
  }

  // create a new listener and connect to the database
  static async create(knex: RawConnectionSource) {
    const listener = new PostgresPubSub(knex);
    try {
      await listener.connect();
    } catch (error) {
      // 호출자가 인스턴스를 받지 못하므로 남은 재연결 타이머나 연결이 없도록 정리합니다.
      await listener.destroy();
      throw error;
    }
    return listener;
  }

  /**
   * 채널에 콜백을 등록하고, 이 등록만 해제하는 동기 함수를 돌려줍니다.
   * 해제 함수는 여러 번 호출해도 한 번만 적용됩니다.
   * 다른 구독자와 채널을 공유하므로 UNLISTEN은 보내지 않고 콜백만 떼어냅니다.
   */
  listenEvent(channel: string, callback: OnSubscribed): () => void {
    if (this.isDestroyed) {
      return () => {};
    }

    let callbacks = this.listeners.get(channel);
    if (!callbacks) {
      callbacks = new Map<OnSubscribed, number>();
      this.listeners.set(channel, callbacks);
      if (this.connection) {
        this.listen(this.connection, channel);
      }
    }
    const registered = callbacks;
    registered.set(callback, (registered.get(callback) ?? 0) + 1);

    let disposed = false;
    return () => {
      if (disposed) {
        return;
      }
      disposed = true;

      const remaining = (registered.get(callback) ?? 0) - 1;
      if (remaining > 0) {
        registered.set(callback, remaining);
      } else {
        registered.delete(callback);
      }
      if (registered.size === 0 && this.listeners.get(channel) === registered) {
        this.listeners.delete(channel);
      }
    };
  }

  private async openConnection() {
    const connection: PostgresConnection = await this.knex.client.acquireRawConnection();
    if (this.isDestroyed) {
      await this.closeConnection(connection);
      return;
    }

    this.useConnection(connection);
    try {
      await Promise.all(
        Array.from(this.listeners.keys(), (channel) => connection.query(`LISTEN ${channel}`)),
      );
      if (this.connection !== connection && !this.isDestroyed) {
        throw new Error("LISTEN connection ended before it was ready");
      }
    } catch (error) {
      await this.dropConnection(connection);
      if (this.isDestroyed) {
        return;
      }
      throw error;
    }
    this.reconnectAttempts = 0;
  }

  private useConnection(connection: PostgresConnection) {
    const onNotification = ({ channel, payload }: PostgresNotification) => {
      const callbacks = this.listeners.get(channel);
      if (callbacks) {
        this.dispatch(callbacks.keys(), ok(payload && payload.length !== 0 ? payload : null));
      }
    };
    const onError = (error: Error) => {
      this.dispatch(
        Array.from(this.listeners.values()).flatMap((callbacks) => Array.from(callbacks.keys())),
        err(error),
      );
    };
    const onEnd = () => {
      if (this.connection !== connection) {
        return;
      }
      // 직접 닫은 연결은 먼저 리스너를 떼므로 여기에 오는 것은 예상치 못한 끊김뿐입니다.
      this.detach();
      this.scheduleReconnect();
    };

    connection.on("end", onEnd);
    connection.on("notification", onNotification);
    connection.on("error", onError);
    this.connection = connection;
    this.detachConnection = () => {
      connection.off("end", onEnd);
      connection.off("notification", onNotification);
      connection.off("error", onError);
    };
  }

  private detach() {
    this.detachConnection?.();
    this.detachConnection = null;
    this.connection = null;
  }

  private async dropConnection(connection: PostgresConnection) {
    if (this.connection === connection) {
      this.detach();
    }
    await this.closeConnection(connection);
  }

  private closeConnection(connection: PostgresConnection): Promise<void> {
    let closing = this.closing.get(connection);
    if (!closing) {
      closing = Promise.resolve()
        .then(() => this.knex.client.destroyRawConnection(connection))
        .catch((error: Error) => {
          logger.warn("Failed to close the tasks LISTEN connection: {error}", { error });
        })
        .finally(() => {
          this.closing.delete(connection);
        });
      this.closing.set(connection, closing);
    }
    return closing;
  }

  private listen(connection: PostgresConnection, channel: string) {
    connection.query(`LISTEN ${channel}`).catch((error: Error) => {
      // 이미 끊기거나 교체된 연결이면 재연결 과정에서 모든 채널을 다시 LISTEN합니다.
      if (this.connection !== connection) {
        return;
      }
      logger.warn("Failed to LISTEN {channel}; reconnecting: {error}", { channel, error });
      void this.dropConnection(connection);
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect() {
    if (this.isDestroyed || this.reconnectTimer) {
      return;
    }

    const delay = Math.min(
      RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempts,
      RECONNECT_MAX_DELAY_MS,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((error: Error) => {
        if (!this.isDestroyed) {
          logger.warn("Failed to reconnect the tasks LISTEN connection: {error}", { error });
        }
        this.scheduleReconnect();
      });
    }, delay);
  }

  private dispatch(callbacks: Iterable<OnSubscribed>, result: Result<string | null>) {
    // 동기 throw와 reject 모두 여기서 처리해 다른 콜백과 연결에 영향을 주지 않게 합니다.
    void Promise.allSettled(
      Array.from(
        callbacks,
        (callback) => new Promise<void>((resolve) => resolve(callback(result))),
      ),
    );
  }
}
