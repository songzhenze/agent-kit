import { createServer, type IncomingMessage, type Server } from 'node:http';
import { z } from 'zod';
import { KitError, type Actor, type Code, type MemoryScope, type Task } from './types.js';

export interface HttpRuntime {
  start(agent: string, input: unknown, options: MemoryScope & { requestKey: string; sessionId?: string }): Promise<Task>;
  get(id: string, actor: Actor): Promise<Task>;
  decide(id: string, options: { actor: Actor; approve: boolean; revision: number }): Promise<Task>;
  cancel(id: string, actor: Actor): Promise<Task>;
}

const status: Record<Code, number> = {
  INVALID_CONFIG: 500, INVALID_INPUT: 400, INVALID_OUTPUT: 502, NOT_FOUND: 404, FORBIDDEN: 403,
  CONFLICT: 409, VERSION_CHANGED: 409, EXPIRED: 410, CANCELLED: 409, TIMEOUT: 504, BUSY: 429, USER_LIMIT: 429,
  BUDGET_EXCEEDED: 429, MODEL_BUSY: 503, MODEL_ERROR: 502, TOOL_ERROR: 502, STALE_ACTION: 409,
  UNCERTAIN: 409, NOT_APPLIED: 409, NO_EVIDENCE: 422, INTERNAL_ERROR: 500,
};
const maxBytes = 64 * 1024;
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const start = z.strictObject({ agent: identifier, input: z.unknown(), requestKey: identifier, sessionId: identifier.optional() });
const decision = z.strictObject({ approve: z.boolean(), revision: z.int().nonnegative() });
const cancel = z.strictObject({});

class RequestError extends KitError {
  constructor(readonly httpStatus: number, code: Code = 'INVALID_INPUT') { super(code); }
}

async function body(req: IncomingMessage, allowEmpty = false): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new RequestError(413);
    chunks.push(chunk);
  }
  if (!bytes && allowEmpty) return {};
  const type = req.headers['content-type'] ?? '';
  if (req.headersDistinct['content-type']?.length !== 1 || req.headers['content-encoding'] ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type))
    throw new RequestError(415);
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
    return JSON.parse(json);
  } catch { throw new KitError('INVALID_INPUT'); }
}

async function route(runtime: HttpRuntime, req: IncomingMessage, actor: Actor): Promise<Task> {
  const { url, method } = req;
  const size = Number(req.headers['content-length'] ?? 0);
  if (size > maxBytes) throw new RequestError(413);
  if (method === 'POST' && url === '/tasks') {
    const parsed = start.safeParse(await body(req));
    if (!parsed.success) throw new KitError('INVALID_INPUT');
    const { agent, input, ...options } = parsed.data;
    return runtime.start(agent, input, { actor, ...options });
  }
  const [, id, action] = /^\/tasks\/([^/]+)(?:\/(decision|cancel))?$/.exec(url ?? '') ?? [];
  if (!id || !identifier.safeParse(id).success) throw new KitError('NOT_FOUND');
  if (method === 'GET' && !action) {
    if (size || req.headers['transfer-encoding']) throw new KitError('INVALID_INPUT');
    return runtime.get(id, actor);
  }
  if (method === 'POST' && action === 'decision') {
    const parsed = decision.safeParse(await body(req));
    if (!parsed.success) throw new KitError('INVALID_INPUT');
    return runtime.decide(id, { actor, ...parsed.data });
  }
  if (method === 'POST' && action === 'cancel') {
    if (!cancel.safeParse(await body(req, true)).success) throw new KitError('INVALID_INPUT');
    return runtime.cancel(id, actor);
  }
  throw new KitError('NOT_FOUND');
}

// A server-side caller supplies the token verifier and owns listen()/close().
export function createAgentServer(runtime: HttpRuntime, authenticate: (bearer: string) => Actor | undefined): Server {
  return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const { origin, host } = req.headers;
      if ((origin !== undefined && origin !== `http://${host}`) || req.headers['sec-fetch-site'] === 'cross-site')
        throw new KitError('FORBIDDEN');
      const token = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? '')?.[1];
      const actor = token && req.headersDistinct.authorization?.length === 1 ? authenticate(token) : undefined;
      if (!actor) throw new RequestError(401, 'FORBIDDEN');
      const { fingerprint, ...task } = await route(runtime, req, actor);
      res.end(JSON.stringify({ task }));
    } catch (error) {
      const code = error instanceof KitError && Object.hasOwn(status, error.code) ? error.code : 'INTERNAL_ERROR';
      res.statusCode = error instanceof RequestError ? error.httpStatus : status[code];
      if (res.statusCode === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      if (!req.complete) res.setHeader('Connection', 'close');
      res.end(JSON.stringify({ error: code }));
    }
  });
}
