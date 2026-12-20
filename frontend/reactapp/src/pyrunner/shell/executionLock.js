// Mutual-exclusion lock so Run and Shell never share the worker simultaneously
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
