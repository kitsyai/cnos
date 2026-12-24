import { check, HostedError, type FailureCode } from './protocol.js';

// JSON.parse alone collapses repeated keys and rounds unsafe number tokens.
// Walk the validated lexical input before exposing any parsed object.
export function decode(bytes: Uint8Array, limit: number, code: FailureCode): unknown {
  try {
    check(bytes.byteLength <= limit);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const data: unknown = JSON.parse(text);
    const stack: Set<string>[] = [];
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (c === '{' || c === '[') {
        check(stack.length < 10);
        stack.push(new Set());
        continue;
      }
      if (c === '}' || c === ']') {
        stack.pop();
        continue;
      }
      if (c === '"') {
        const start = i++;
        while (text[i] !== '"') {
          if (text[i] === '\\') i++;
          i++;
        }
        const value: string = JSON.parse(text.slice(start, i + 1));
        check(!/[\ud800-\udfff]/u.test(value));
        let next = i + 1;
        while (next < text.length && /\s/.test(text[next]!)) next++;
        if (text[next] === ':') {
          const fields = stack.at(-1)!;
          check(!fields.has(value));
          fields.add(value);
        }
      } else if (/[0-9-]/.test(c)) {
        const start = i;
        while (i + 1 < text.length && /[0-9.eE+-]/.test(text[i + 1]!)) i++;
        const token = text.slice(start, i + 1);
        check(/^-?[0-9]+$/.test(token) && Number.isSafeInteger(Number(token)));
      }
    }
    return data;
  } catch {
    throw new HostedError(code);
  }
}

// Snapshot typed inputs before any asynchronous credential lookup.
export function snapshot(value: unknown, limit = 16 << 10): unknown {
  try {
    const bytes = Buffer.from(JSON.stringify(value));
    return decode(bytes, limit, 'invalid_request');
  } catch {
    throw new HostedError('invalid_request');
  }
}
