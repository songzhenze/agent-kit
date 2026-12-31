import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { desktopState, desktopView, type DesktopDriver, type DesktopView } from './desktop.js';
import { KitError } from './types.js';

const response = z.object({
  version: z.literal('2.7'), command: z.string(), ok: z.literal(true), data: z.unknown(),
});
const windows = z.array(z.object({
  id: z.string().min(1).regex(/^[^-]/), pid: z.int().positive(), process_instance: z.string().min(1),
  app_name: z.string(), title: z.string().optional(), accessible: z.boolean(), minimized: z.boolean().optional(),
}));
const snapshot = z.object({
  app: z.string(), complete: z.literal(true), identity_unproven: z.literal(false).optional(),
  snapshot_id: z.string().regex(/^s[a-z0-9]+$/), window: z.object({ id: z.string(), title: z.string() }),
  tree: z.unknown(),
});
const node = z.object({
  native_id: z.object({ value: z.string() }).optional(), role: z.string(), ref_id: z.string().optional(),
  states: z.array(z.string()).default([]), available_actions: z.array(z.string()).default([]),
  subtree_truncated: z.literal(false).optional(), children: z.array(z.unknown()).default([]),
  value: z.unknown().optional(),
});
const delivered = z.object({
  action: z.literal('set-value'), disposition: z.object({ delivery: z.literal('delivered_verified') }),
  details: z.object({ verification_scope: z.literal('element_value') }),
});

function assertTarget(ok: unknown): asserts ok {
  if (!ok) throw new KitError('TOOL_ERROR');
}

// No shell, inherited model credentials, CLI profiles, screen capture or caller-supplied flags.
async function command(binary: string, home: string, signal: AbortSignal, args: string[], input?: string) {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = { AGENT_DESKTOP_HOME: home };
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'LANG', 'DISPLAY', 'XAUTHORITY',
    'XDG_RUNTIME_DIR', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'AT_SPI_BUS_ADDRESS'])
    if (process.env[key]) env[key] = process.env[key];
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(binary, args, {
      signal, timeout: 6000, killSignal: 'SIGKILL', windowsHide: true,
      maxBuffer: 1_048_576, encoding: 'utf8', env,
    }, (error, out) => error ? reject(new KitError('TOOL_ERROR')) : resolve(out));
    child.stdin?.on('error', () => reject(new KitError('TOOL_ERROR')));
    child.stdin?.end(input);
  });
  signal.throwIfAborted();
  const result = response.parse(JSON.parse(stdout));
  assertTarget(result.command === args[0]);
  return result.data;
}

type Run = (args: string[], input?: string) => Promise<unknown>;

async function observe(run: Run, view: DesktopView, writable?: string) {
  const list = windows.parse(await run(['list-windows', '--app', view.app]));
  const candidates = list.filter(w => w.app_name === view.app && w.title === view.title &&
    (view.pid === undefined || w.pid === view.pid));
  const owner = candidates[0];
  assertTarget(candidates.length === 1 && owner?.accessible && !owner.minimized);
  const data = snapshot.parse(await run(['snapshot', '--app', view.app, '--window-id', owner.id, '--compact']));
  assertTarget(data.app === view.app && data.window.id === owner.id && data.window.title === view.title);

  // Keep static labels for record checks. Never give the model raw trees or CLI refs.
  const found = new Map<string, string>();
  const pending = [data.tree];
  let ref: string | undefined;
  while (pending.length) {
    const item = node.parse(pending.pop());
    pending.push(...item.children);
    const key = item.native_id?.value;
    if (!key || !view.fields.includes(key)) continue;
    assertTarget(!found.has(key) && ['textfield', 'statictext'].includes(item.role) &&
      !item.states.some(state => /secure|password|protected|hidden|offscreen|disabled/i.test(state)) &&
      typeof item.value === 'string');
    found.set(key, item.value);
    if (key === writable) {
      ref = item.ref_id;
      assertTarget(item.role === 'textfield' && item.available_actions.includes('SetValue') &&
        ref?.startsWith('@' + data.snapshot_id + ':') && /^@s[a-z0-9]+:e\d+$/.test(ref));
    }
  }
  assertTarget(found.size === view.fields.length);
  const state = desktopState.parse({
    instance: JSON.stringify([owner.pid, owner.process_instance, owner.id]),
    values: Object.fromEntries(view.fields.map(key => [key, found.get(key)])),
  });
  return { state, ref };
}

export function createAgentDesktop(binary: string): DesktopDriver {
  if (!isAbsolute(binary)) throw new KitError('INVALID_CONFIG');
  let verified = false;
  async function use<T>(signal: AbortSignal, work: (run: Run) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const home = await mkdtemp(join(tmpdir(), 'kit-desktop-'));
    const run: Run = (args, input) => command(binary, home, signal, args, input);
    try {
      if (!verified) {
        z.object({ version: z.literal('1.4.1') }).parse(await run(['version']));
        verified = true;
      }
      return await work(run);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof KitError) throw error;
      throw new KitError('TOOL_ERROR');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 2 });
    }
  }
  return {
    read(view, signal) {
      return use(signal, async run => (await observe(run, desktopView.parse(view))).state);
    },
    replace(view, expected, field, value, signal) {
      return use(signal, async run => {
        const target = desktopView.parse(view);
        const { state, ref } = await observe(run, target, field);
        if (!ref || !isDeepStrictEqual(state, expected)) throw new KitError('STALE_ACTION');
        const after = desktopState.parse({ ...state, values: { ...state.values, [field]: value } });
        delivered.parse(await run(['set-value', ref, '--stdin'], value));
        const current = await observe(run, target);
        assertTarget(isDeepStrictEqual(current.state, after));
      });
    },
  };
}
