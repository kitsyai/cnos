import { createHash } from 'node:crypto';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { decode } from './json.js';
import {
  CONFIG,
  check,
  exact,
  HostedError,
  id,
  type Binding,
  type FailureCode,
} from './protocol.js';

const maxBytes = 1 << 20;
function upstream(
  status: number,
  body: unknown,
  secret: boolean,
  control: boolean,
): FailureCode | undefined {
  if (
    !exact(body, secret || control ? ['error'] : ['contract', 'error']) ||
    (!secret && !control && body.contract !== CONFIG)
  )
    return;
  const code = body.error;
  if (status === 400 && (code === 'invalid_request' || code === 'explicit_context_required'))
    return 'invalid_request';
  if (status === 404 && code === 'not_found') return code;
  if (
    status === 409 &&
    (code === 'conflict' ||
      (secret && (code === 'idempotency_conflict' || code === 'external_effect_uncertain')))
  )
    return code;
  if (status === 422 && code === 'unsupported') return code;
  if (status === 429 && code === 'quota_exceeded') return code;
  if (status === 503 && (code === 'integrity_failure' || code === 'unavailable')) return code;
}

function origin(b: Binding) {
  try {
    const url = new URL(b.origin);
    check(url.origin === b.origin && url.hostname);
    check(
      url.protocol === 'https:' ||
        (b.allowLoopbackHTTP === true &&
          url.protocol === 'http:' &&
          ['127.0.0.1', '[::1]'].includes(url.hostname)),
      'denied',
    );
    return url;
  } catch (e) {
    throw e instanceof HostedError ? e : new HostedError('invalid_request');
  }
}

export function beforeDispatch<T>(run: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new HostedError('cancelled'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve()
      .then(run)
      .then(resolve, () => reject(new HostedError('unavailable')))
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

export function endpoint(product: 'kaa' | 'cnosc', binding: Binding) {
  const b = { ...binding };
  check(id(b.tenant) && id(b.workspace));
  check(typeof b.token === 'function', 'denied');
  const url = origin(b);
  const secret = product === 'kaa';
  const prefix = secret ? 'X-Kaa' : 'X-CNOSC';
  let session: { stamp: string; until: number; child: Promise<string> } | undefined;
  return async function post(
    path: string,
    body: string,
    access: string | undefined,
    cancel?: AbortSignal,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(30000);
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    let token = await beforeDispatch(() => b.token(signal), signal);
    check(!signal.aborted, 'cancelled');
    if (!secret && typeof token === 'string' && token.startsWith('cnosc_r1_')) {
      const match = /^cnosc_r1_([0-9a-f]{2,256})\.[a-f0-9]{64}$/.exec(token);
      check(
        match && match[1]!.length % 2 === 0 && id(Buffer.from(match[1]!, 'hex').toString()),
        'denied',
      );
      const stamp = createHash('sha256').update(token).digest('hex');
      const now = Date.now();
      if (session?.stamp !== stamp || now >= session.until) {
        // Renewal is shared. A single cancelled caller must not invalidate
        // other waiters or dispatch its own operation after cancellation.
        const child = send(
          '/v1/workload/token',
          '{}',
          undefined,
          AbortSignal.timeout(30000),
          token,
        ).then((result) => {
          check(
            exact(result, ['token', 'expires_in']) &&
              result.expires_in === 900 &&
              typeof result.token === 'string' &&
              result.token.startsWith('cnosc_w1_' + match[1] + '.') &&
              /^cnosc_w1_[a-f0-9]+\.[a-f0-9]{64}$/.test(result.token),
            'integrity_failure',
          );
          return result.token;
        });
        session = { stamp, until: now + 14 * 60000, child };
        void child.catch(() => {
          if (session?.child === child) session = undefined;
        });
      }
      const pending = session.child;
      token = await new Promise<string>((resolve, reject) => {
        const abort = () => reject(new HostedError('cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        void pending
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', abort));
      });
      check(!signal.aborted, 'cancelled');
    }
    check(
      typeof token === 'string' &&
        token.startsWith(product + '_w1_') &&
        /^[A-Za-z0-9_.-]+$/.test(token),
      'denied',
    );
    return send(path, body, access, signal, token);
  };
  function send(
    path: string,
    body: string,
    access: string | undefined,
    signal: AbortSignal,
    token: string,
  ): Promise<unknown> {
    const control = path === '/v1/flags/evaluate' || path.startsWith('/v1/agents/');
    let dispatched = false;
    const unknown = (): FailureCode =>
      secret && dispatched
        ? 'external_effect_uncertain'
        : signal.aborted
          ? 'cancelled'
          : 'unavailable';
    return new Promise((resolve, reject) => {
      const fail = (code: FailureCode) => reject(new HostedError(code));
      try {
        // A fresh agentless connection avoids pools, redirects, cookies and retries.
        const request = url.protocol === 'https:' ? https : http;
        const req = request(
          url,
          {
            method: 'POST',
            path,
            agent: false,
            signal,
            ca: b.ca,
            minVersion: 'TLSv1.2',
            rejectUnauthorized: true,
            maxHeaderSize: 32768,
            headers: {
              Authorization: 'Bearer ' + token,
              [prefix + '-Tenant-Account']: b.tenant,
              [prefix + '-Workspace']: b.workspace,
              'Content-Length': Buffer.byteLength(body),
              ...(access ? { 'Idempotency-Key': access } : { 'Content-Type': 'application/json' }),
            },
          },
          (res) => {
            const status = res.statusCode ?? 0;
            res.on('error', () => fail(unknown()));
            if (path === '/v1/workload/token' && status === 429) {
              fail('quota_exceeded');
              res.destroy();
              return;
            }
            if (status === 401 || status === 403) {
              fail('denied');
              res.destroy();
              return;
            }
            const malformed = status === 200 ? 'integrity_failure' : unknown();
            if (
              res.headersDistinct['content-type']?.length !== 1 ||
              res.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !==
                'application/json' ||
              res.headers['content-encoding'] !== undefined
            ) {
              fail(malformed);
              res.destroy();
              return;
            }
            let length = 0;
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => {
              length += chunk.length;
              if (length > maxBytes) {
                fail(malformed);
                res.destroy();
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              if (!res.complete || signal.aborted) return fail(unknown());
              try {
                const result = decode(Buffer.concat(chunks), maxBytes, malformed);
                if (status === 200) resolve(result);
                else fail(upstream(status, result, secret, control) ?? unknown());
              } catch {
                fail(malformed);
              }
            });
          },
        );
        req.on('socket', (socket) =>
          socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
            dispatched = true;
          }),
        );
        req.on('error', () => fail(unknown()));
        req.end(body);
      } catch {
        fail(unknown());
      }
    });
  }
}
