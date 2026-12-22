import test from 'node:test';
import assert from 'node:assert/strict';
import { sendTelegramLongMessage, splitTelegramMessage } from '../lib/telegram.js';

test('sends a short message in one request', async () => {
  const sent = [];
  await sendTelegramLongMessage(async message => sent.push(message), 'hello');
  assert.deepEqual(sent, ['hello']);
});

test('splits long messages without losing content or exceeding the limit', () => {
  const message = 'line one\n' + 'x'.repeat(9000) + '\nend';
  const chunks = splitTelegramMessage(message, 4000);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 4000));
  assert.equal(chunks.join(''), message);
});

test('does not split UTF-16 surrogate pairs', () => {
  const message = 'a'.repeat(3999) + '😀' + 'b';
  const chunks = splitTelegramMessage(message, 4000);
  assert.equal(chunks.join(''), message);
  assert.ok(chunks.every(chunk => chunk.length <= 4000));
  assert.equal(chunks[0], 'a'.repeat(3999));
});

test('rejects an invalid sender or message', async () => {
  await assert.rejects(() => sendTelegramLongMessage(null, 'hello'), /sendMessage/);
  assert.throws(() => splitTelegramMessage(123), /message/);
});
