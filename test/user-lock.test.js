import test from 'node:test';
import assert from 'node:assert/strict';
import { withUserLock } from '../lib/user-lock.js';

test('serializes operations for the same user', async () => {
  const events = [];
  let releaseFirst;
  let markStarted;
  const firstStarted = new Promise(resolve => { markStarted = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });

  const first = withUserLock('user-1', async () => {
    events.push('first:start');
    markStarted();
    await firstGate;
    events.push('first:end');
  });

  await firstStarted;
  const second = withUserLock('user-1', async () => { events.push('second:start'); });
  await Promise.resolve();
  assert.deepEqual(events, ['first:start']);

  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start']);
});

test('allows different users to proceed independently', async () => {
  const started = [];
  await Promise.all([
    withUserLock('user-a', async () => { started.push('a'); }),
    withUserLock('user-b', async () => { started.push('b'); }),
  ]);
  assert.deepEqual(new Set(started), new Set(['a', 'b']));
});
