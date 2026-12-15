const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/**
 * SIGINT/SIGTERM 종료 핸들러를 한 번씩 등록하고, 자신이 등록한 리스너만 제거하는 함수를 돌려줍니다.
 * 제거 함수는 여러 번 호출해도 안전합니다.
 */
export function installShutdownSignalHandlers(handler: () => void): () => void {
  for (const signal of SHUTDOWN_SIGNALS) {
    process.once(signal, handler);
  }
  return () => {
    for (const signal of SHUTDOWN_SIGNALS) {
      process.removeListener(signal, handler);
    }
  };
}
