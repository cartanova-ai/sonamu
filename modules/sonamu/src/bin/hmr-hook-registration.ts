const hmrHookInitializedMarker = Symbol.for("sonamu.hmr-hook.initialized");

export function markHmrHookInitialized(): void {
  Reflect.set(globalThis, hmrHookInitializedMarker, true);
}

export function isHmrHookInitialized(): boolean {
  return Object.hasOwn(globalThis, hmrHookInitializedMarker);
}
