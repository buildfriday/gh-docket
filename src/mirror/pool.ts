/**
 * Run fn over items, `size` at a time. After the first failure no new item starts, every item already
 * running is awaited, and then the first failure is thrown: nothing is left writing when the caller
 * closes the store or releases the writer lock.
 */
export async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  let failure: { error: unknown } | null = null;
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    for (let next = queue.shift(); next !== undefined && !failure; next = queue.shift()) {
      try { await fn(next); } catch (error) { failure ??= { error }; }
    }
  }));
  if (failure) throw (failure as { error: unknown }).error;
}
