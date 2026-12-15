import { describe, expect, it } from "vitest";

import { installShutdownSignalHandlers } from "../shutdown-signals";

describe("installShutdownSignalHandlers", () => {
  it("자신이 등록한 SIGINT/SIGTERM 리스너만 제거하고, 여러 번 제거해도 안전하다", () => {
    const other = () => {};
    process.on("SIGTERM", other);
    const before = {
      SIGINT: process.listenerCount("SIGINT"),
      SIGTERM: process.listenerCount("SIGTERM"),
    };

    const remove = installShutdownSignalHandlers(() => {});
    expect(process.listenerCount("SIGINT")).toBe(before.SIGINT + 1);
    expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM + 1);

    remove();
    remove();
    expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
    expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM);
    expect(process.listeners("SIGTERM")).toContain(other);
    process.removeListener("SIGTERM", other);
  });
});
