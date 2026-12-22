/**
 * Telegram text-message splitting and delivery helpers.
 * Messages stay below Telegram's 4096 UTF-16-unit text limit.
 */
export function splitTelegramMessage(message, maxLength = 4000) {
  if (typeof message !== 'string') throw new TypeError('message must be a string');
  if (!Number.isInteger(maxLength) || maxLength < 1) throw new RangeError('maxLength must be a positive integer');
  if (!message) return [];

  const chunks = [];
  let remaining = message;

  while (remaining.length > maxLength) {
    const newline = remaining.lastIndexOf('\n', maxLength - 1);
    let cut = newline >= Math.floor(maxLength / 2) ? newline + 1 : maxLength;

    // Do not split a UTF-16 surrogate pair, such as a supplementary emoji.
    if (
      cut < remaining.length &&
      cut > 0 &&
      remaining.charCodeAt(cut - 1) >= 0xd800 &&
      remaining.charCodeAt(cut - 1) <= 0xdbff &&
      remaining.charCodeAt(cut) >= 0xdc00 &&
      remaining.charCodeAt(cut) <= 0xdfff
    ) cut -= 1;

    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

export async function sendTelegramLongMessage(sendMessage, message, maxLength = 4000) {
  if (typeof sendMessage !== 'function') throw new TypeError('sendMessage must be a function');
  for (const chunk of splitTelegramMessage(message, maxLength)) {
    await sendMessage(chunk);
  }
}
