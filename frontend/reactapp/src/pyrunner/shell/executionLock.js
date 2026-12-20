// Synchronous mutual-exclusion lock shared between Run and Shell.
// Only one worker task may run at a time (single worker, single namespace,
// single sync-message input channel, single TaskClient runId).

export function createExecutionLock(onChange) {
  let owner = null;
  return {
    tryAcquire(kind) {
      if (owner !== null) return false;
      owner = kind;
      onChange?.(owner);
      return true;
    },
    release(kind) {
      if (owner !== kind) return false;
      owner = null;
      onChange?.(owner);
      return true;
    },
    getOwner() {
      return owner;
    },
    isLocked() {
      return owner !== null;
    },
  };
}
