/**
 * Serialize work per user without blocking operations for different users.
 */
const userLocks = new Map();

export async function withUserLock(userId, work) {
  const previous = userLocks.get(userId) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  userLocks.set(userId, current);

  await previous;
  try {
    return await work();
  } finally {
    release();
    if (userLocks.get(userId) === current) userLocks.delete(userId);
  }
}
