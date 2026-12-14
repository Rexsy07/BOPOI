/**
 * Client-side idempotency / duplicate-submission guard with bounded TTL pruning.
 * Prevents double-clicks and concurrent bursts from triggering duplicate API calls
 * or duplicate Supabase writes.
 */
export function createMutationLockGuard(maxEntries = 120) {
  const locks = new Map<string, number>();

  return {
    acquire(key: string, windowMs = 1500): boolean {
      const now = Date.now();
      if (locks.size > maxEntries) {
        for (const [k, expiresAt] of locks.entries()) {
          if (expiresAt <= now) {
            locks.delete(k);
          }
        }
      }
      const expiresAt = locks.get(key) || 0;
      if (expiresAt > now) {
        return false;
      }
      locks.set(key, now + Math.max(1, windowMs));
      return true;
    },
    release(key: string): void {
      locks.delete(key);
    },
    size(): number {
      return locks.size;
    },
  };
}
