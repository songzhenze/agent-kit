// Opt-in macOS integration test. Never use customer windows or model credentials.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createAgentDesktop } from '../dist/src/index.js';
import { demonstrate, offline } from '../dist/examples/desktop.js';

const fixture = `
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let source = Bundle.main.bundleIdentifier == "local.kit.KitOrder"
let window = NSWindow(contentRect: NSMakeRect(0, 0, 420, 165), styleMask: [.titled], backing: .buffered, defer: false)
window.title = source ? "Order" : "Draft"
window.center()
let fields = source ? [("Order", "DEMO-1024"), ("ETA", "2027-01-16"), ("ATA", "2027-01-17")] :
    [("Order", "DEMO-1024"), ("Date", "pending")]
var target: NSTextField?
for (i, entry) in fields.enumerated() {
    let field = NSTextField(string: entry.1)
    field.setAccessibilityIdentifier(entry.0)
    field.setAccessibilityLabel(entry.0)
    field.frame = NSMakeRect(30, 110 - 40 * CGFloat(i), 360, 24)
    window.contentView?.addSubview(field)
    if entry.0 == "Date" { target = field }
}
window.orderBack(nil)
DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { print("ready"); fflush(stdout) }
let timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
    if target?.stringValue == "2027-01-16" {
        FileManager.default.createFile(atPath: CommandLine.arguments[1], contents: nil)
    }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 60) { NSApp.terminate(nil) }
app.run()
`;

assert.equal(process.platform, 'darwin', '本机验证需要 macOS 和 Swift 编译器');
const binary = resolve(process.env.AGENT_DESKTOP_BIN || 'output/agent-desktop-1.4.1/agent-desktop');
const run = promisify(execFile);
const dir = await mkdtemp(join(tmpdir(), 'kit-window-'));
const children = [];
const abort = new AbortController();
const stop = () => abort.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]);
const receipt = join(dir, 'verified');

async function open(name) {
  const app = join(dir, name + '.app', 'Contents');
  const exe = join(app, 'MacOS', name);
  await mkdir(join(app, 'MacOS'), { recursive: true });
  await writeFile(join(app, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>local.kit.${name}</string><key>CFBundleName</key><string>${name}</string>
    <key>CFBundleExecutable</key><string>${name}</string><key>CFBundlePackageType</key><string>APPL</string>
    </dict></plist>`);
  await copyFile(join(dir, 'fixture'), exe);
  const child = spawn(exe, [receipt], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  const [chunk] = await once(child.stdout, 'data', { signal });
  assert.equal(chunk.toString().trim(), 'ready');
  assert.ok(child.pid);
  return child.pid;
}

try {
  await writeFile(join(dir, 'fixture.swift'), fixture);
  await run('/usr/bin/swiftc', ['fixture.swift', '-o', 'fixture'], { cwd: dir, signal });
  const source = await open('KitOrder');
  const target = await open('KitDraft');
  const driver = createAgentDesktop(binary);
  try {
    await demonstrate(driver, offline, signal, { source, target });
  } catch (error) {
    console.error('请确认桌面已解锁、辅助功能可用，且 CLI 为 Agent Desktop 1.4.1。');
    throw error;
  }
  for (let i = 0; ; i++) {
    try { await access(receipt); break; }
    catch (error) {
      if (error.code !== 'ENOENT' || i >= 30) throw error;
      await wait(100, undefined, { signal });
    }
  }
  console.log('macOS 跨应用验收通过，目标应用已独立确认正确日期。');
} finally {
  for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
  await rm(dir, { recursive: true, force: true });
}
