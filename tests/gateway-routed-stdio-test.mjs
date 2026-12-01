import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import test from "node:test";
import { startGateway } from "../gateway/server.mjs";
import { maxNativeResponseFrame, readMessages, writeMessage } from "../gateway/ipc.mjs";
import { runRoutedStdio } from "../gateway/routed-stdio.mjs";
import { connectGateway } from "../gateway/ipc.mjs";
import { RpcPeer } from "../gateway/rpc-peer.mjs";

const frontend = path.resolve(import.meta.dirname, "../gateway/routed-stdio.mjs");
const nativeFixture = path.resolve(import.meta.dirname, "fixtures/native-app-server.mjs");
test("RPC framing counts split UTF-8 bytes and stops reading after an oversized line", () => {
  const stream = new PassThrough();
  const received = [], errors = [];
  readMessages(stream, message => received.push(message), error => errors.push(error), { maxFrameBytes: 5 });
  const line = Buffer.from('"旧"\n');
  stream.write(line.subarray(0, 2));
  stream.write(line.subarray(2));
  stream.write('123');
  stream.write('456\n0\n');
  stream.end('1\n');
  assert.deepEqual(received, ["旧"]);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /RPC frame exceeds limit/);
});

test("Desktop output bounds queued ordinary bytes and rejects writes on a closed stream", async t => {
  const limit = 8 * 1024 * 1024;
  const large = "h".repeat(17 * 1024 * 1024);
  const ordinary = "a".repeat(limit - 3); // JSON quotes and LF bring this to exactly 8 MiB.
  let release;
  const output = new Writable({ write(chunk, encoding, done) {
    if (!release) release = done;
    else done();
  } });
  t.after(() => output.destroy());
  const send = value => writeMessage(output, value, undefined, maxNativeResponseFrame);
  send(large);
  send(ordinary);
  send(ordinary);
  const queued = output.writableLength;
  assert.equal(queued, Buffer.byteLength(large) + 3 + 2 * limit);
  assert.throws(() => send("overflow"), /too slow/);
  assert.throws(() => send(large), /large.*pending/);
  assert.equal(output.writableLength, queued);
  release();
  output.end();
  await finished(output);
  assert.throws(() => send("after EOF"), /closed/);
});

for (const viaAperitif of process.platform === "darwin" ? [false, true] : [false]) test(
  `Desktop's initialize-only handshake registers the owning app PID${viaAperitif ? " through the macOS Aperitif helper" : ""}`,
  { timeout: 15000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rt-host-"));
  const config = { home, endpoint: path.join(home, "s"), token: randomUUID(), generation: "fixture", spine: { mcp: false, eventTap: false } };
  const server = await startGateway({ ...config, engines: new Map(), defaultEngine: "fixture" });
  const file = path.join(home, "connection.json"); fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  let executable = process.execPath, nativeCli = process.execPath;
  let args = [frontend, nativeFixture, "app-server"];
  if (viaAperitif) {
    const bundle = path.join(fs.realpathSync(home), "ChatGPT Fixture.app", "Contents");
    executable = path.join(bundle, "MacOS/ChatGPT");
    const helper = path.join(bundle, "Frameworks/Codex Framework.framework/Versions/Current/Helpers/Codex (Aperitif).app/Contents/MacOS/Codex (Aperitif)");
    nativeCli = path.join(bundle, "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
    for (const destination of [executable, helper, nativeCli]) fs.mkdirSync(path.dirname(destination), { recursive: true });
    for (const destination of [executable, helper]) fs.symlinkSync("/bin/bash", destination);
    fs.symlinkSync(process.execPath, nativeCli);
    // Keep both shells alive while the child runs, preserving the app → helper → router ancestry.
    const runChild = ['-c', '"$@"; exit $?', 'fixture'];
    args = [...runChild, helper, ...runChild, process.execPath, ...args];
  }
  const child = spawn(executable, args, { env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH,
    TEST_CCODEX_NATIVE_PROCESS: "test-only", CCODEX_NATIVE_CLI: nativeCli, CCODEX_GATEWAY_CONNECTION: file },
    detached: viaAperitif, stdio: ["pipe", "pipe", "pipe"] });
  const native = new RpcPeer(message => writeMessage(child.stdin, message));
  readMessages(child.stdout, message => native.receive(message)); child.stderr.resume();
  child.once("error", error => native.close(error));
  const exited = new Promise(resolve => child.once("close", code => { native.close(); resolve(code); }));
  let socket; const control = new RpcPeer(message => writeMessage(socket, message));
  t.after(async () => { socket?.destroy(); child.stdin.end(); const timer = setTimeout(() => {
    if (viaAperitif && child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    } else child.kill("SIGKILL");
  }, 6000);
    try { await exited; } finally { clearTimeout(timer); await server.close(); fs.rmSync(home, { recursive: true, force: true }); } });
  const reply = await native.request("initialize", { clientInfo: { name: "desktop-without-notification", version: "1" } });
  assert.equal(reply.userAgent, "native-fixture");
  // Deliberately omit initialized: this is the live Desktop lifecycle.
  socket = await connectGateway(config, message => control.receive(message));
  await control.request("initialize", { clientInfo: { name: "assert-host", version: "1" } });
  let status; const deadline = Date.now() + 5000;
  do { status = await control.request("diy/host/status", {}); if (status.bindings.length) break; await new Promise(resolve => setTimeout(resolve, 20)); } while (Date.now() < deadline);
  assert.equal(status.bindings.length, 1, "A ready Desktop frontend must be available to the execution-switch broker");
  assert.equal(status.bindings[0].frontendPid, viaAperitif ? child.pid : process.pid);
  assert.equal(status.bindings[0].executionSwitch, true);
});

test("routed stdio preserves native profile and runs an external turn through the real shared IPC", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rt-"));
  const nativeHome = path.join(home, "native-profile");
  fs.mkdirSync(nativeHome);
  const config = { home: path.join(home, "enhancement"), endpoint: path.join(home, "s"), token: randomUUID(), generation: "test",
    defaultEngine: "claude", engines: new Map([["claude", { models: async () => [{ id: "fixture" }],
      run: async ({ onSession, onText }) => { onSession("synthetic-native-cli"); onText("synthetic response"); } }]]) };
  const server = await startGateway(config);
  const file = path.join(home, "connection.json");
  fs.writeFileSync(file, JSON.stringify({ ...config, engines: undefined }), { mode: 0o600 });
  const env = { HOME: home, PATH: process.env.PATH, CODEX_HOME: nativeHome,
    CODEX_CLI_PATH: frontend, TEST_CCODEX_NATIVE_PROCESS: "test-only", CCODEX_NATIVE_CLI: process.execPath,
    CCODEX_GATEWAY_CONNECTION: file };
  const child = spawn(process.execPath, [frontend, nativeFixture, "app-server"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes; });
  const peer = new RpcPeer(message => writeMessage(child.stdin, message));
  readMessages(child.stdout, message => peer.receive(message), error => peer.close(error));
  let completed;
  const done = new Promise(resolve => { completed = resolve; });
  peer.onNotification = message => { if (message.method === "turn/completed") completed(message); };
  const exited = new Promise(resolve => child.once("exit", code => { peer.close(); resolve(code); }));
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 6000);
    try { await exited; } finally { clearTimeout(timer); await server.close(); fs.rmSync(home, { recursive: true, force: true }); }
  });
  const init = await peer.request("initialize", { clientInfo: { name: "test", version: "1" } }, { timeoutMs: 5000 });
  assert.equal(init.userAgent, "native-fixture");
  assert.equal(init.codexHome, nativeHome);
  assert.deepEqual(await peer.request("fixture/environment", {}), { codeHome: nativeHome, home, cliOverride: null, connection: null });
  const models = await peer.request("model/list", {});
  assert.deepEqual(models.data.map(model => model.model), ["native-model", "mycodex/claude/fixture"]);
  const { thread } = await peer.request("thread/start", { model: "mycodex/claude/fixture", cwd: home });
  await peer.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "synthetic" }] });
  const timer = setTimeout(() => completed(null), 5000);
  const result = await done; clearTimeout(timer);
  assert.equal(result?.params.turn.status, "completed", stderr);
  const read = await peer.request("thread/read", { threadId: thread.id });
  assert.equal(read.thread.model, "mycodex/claude/fixture");
  assert.equal(read.thread.turns[0].items.at(-1).text, "synthetic response");
  assert.deepEqual(fs.readdirSync(nativeHome), []);
});
test("version and startup preflight are supplied by the original CLI without requiring a gateway", () => {
  for (const arg of ["--version", "--print-startup-config"]) {
    const result = spawnSync(process.execPath, [frontend, nativeFixture, arg], {
      env: { CCODEX_NATIVE_CLI: process.execPath, TEST_CCODEX_NATIVE_PROCESS: "test-only", PATH: process.env.PATH }, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /native-fixture/);
  }
});
test("an executable pointing back to the frontend is rejected before recursion", () => {
  const result = spawnSync(process.execPath, [frontend, "app-server"], {
    env: { CCODEX_NATIVE_CLI: process.execPath, CODEX_CLI_PATH: process.execPath }, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /point back/);
});

test("Local Work exec-server bypass preserves arguments, stdin, output, exit and native environment without a gateway", () => {
  const args = [nativeFixture, "-c", 'forced_login_method="chatgpt"', "exec-server", "--remote", "ws://fixture", "--environment-id", "local"];
  const result = spawnSync(process.execPath, [frontend, ...args], {
    env: { CCODEX_NATIVE_CLI: process.execPath, TEST_CCODEX_NATIVE_PROCESS: "test-only", PATH: process.env.PATH,
      HOME: "/fixture-home", CODEX_HOME: "/fixture-profile", CODEX_CLI_PATH: frontend,
      CCODEX_GATEWAY_CONNECTION: "/does-not-exist", CODEX_EXEC_SERVER_EXIT_ON_STDIN_CLOSE: "1" },
    input: "executor input\n", encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 7, result.stderr);
  assert.equal(result.stderr, "native executor stderr\n");
  assert.deepEqual(JSON.parse(result.stdout), { input: "executor input\n", args: args.slice(1),
    home: "/fixture-home", codeHome: "/fixture-profile", executorFlag: "1", recursive: null, gateway: null });
});

test("large native history resumes without disconnecting the Desktop frontend", { timeout: 10000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rt-history-"));
  const file = path.join(home, "connection.json");
  fs.writeFileSync(file, JSON.stringify({ home, endpoint: path.join(home, "unused"), token: randomUUID(), generation: "test" }), { mode: 0o600 });
  const child = spawn(process.execPath, [frontend, nativeFixture, "app-server"], {
    env: { HOME: home, PATH: process.env.PATH, TEST_CCODEX_NATIVE_PROCESS: "test-only",
      CCODEX_NATIVE_CLI: process.execPath, CCODEX_GATEWAY_CONNECTION: file }, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  const peer = new RpcPeer(message => writeMessage(child.stdin, message));
  readMessages(child.stdout, message => peer.receive(message), error => peer.close(error), { maxFrameBytes: 16 * 1024 * 1024 });
  const exited = new Promise(resolve => child.once("close", code => { peer.close(); resolve(code); }));
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5500);
    try { await exited; } finally { clearTimeout(timer); fs.rmSync(home, { recursive: true, force: true }); }
  });
  await peer.request("initialize", { clientInfo: { name: "desktop", version: "1" } }, { timeoutMs: 5000 });
  const { thread } = await peer.request("thread/resume", { threadId: "fixture-large-history", excludeTurns: false }, { timeoutMs: 5000 });
  assert.equal(thread.id, "fixture-large-history");
  assert.ok(thread.turns[0].items[0].text === "旧".repeat(3 * 1024 * 1024));
  const models = await peer.request("model/list", {}, { timeoutMs: 5000 });
  assert.equal(models.data[0].model, "native-model");
});

test("native app-server exit closes the frontend without retrying or leaving an idle wrapper", { timeout: 10000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rt-crash-"));
  const file = path.join(home, "connection.json");
  fs.writeFileSync(file, JSON.stringify({ home, endpoint: path.join(home, "unused"), token: randomUUID(), generation: "test" }), { mode: 0o600 });
  const child = spawn(process.execPath, [frontend, nativeFixture, "app-server"], {
    env: { HOME: home, PATH: process.env.PATH, TEST_CCODEX_NATIVE_PROCESS: "test-only",
      CCODEX_NATIVE_CLI: process.execPath, CCODEX_GATEWAY_CONNECTION: file }, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  const peer = new RpcPeer(message => writeMessage(child.stdin, message));
  readMessages(child.stdout, message => peer.receive(message), error => peer.close(error));
  const exited = new Promise(resolve => child.once("exit", code => { peer.close(); resolve(code); }));
  t.after(async () => { child.stdin.end(); child.kill("SIGKILL"); await exited; fs.rmSync(home, { recursive: true, force: true }); });
  await peer.request("initialize", { clientInfo: { name: "test", version: "1" } }, { timeoutMs: 5000 });
  await assert.rejects(peer.request("fixture/crash", {}, { timeoutMs: 5000 }), /disconnected/);
  assert.equal(await exited, 1);
  assert.deepEqual(fs.readdirSync(home), ["connection.json"]);
});

test("routed stdio tears down the native peer when Desktop closes a blocked output", { timeout: 10000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rt-output-close-"));
  const file = path.join(home, "connection.json");
  fs.writeFileSync(file, JSON.stringify({ home, endpoint: path.join(home, "unused"), token: randomUUID(), generation: "test" }), { mode: 0o600 });
  const input = new PassThrough();
  const initialized = Promise.withResolvers();
  const output = new Writable({ write(chunk, encoding, done) {
    if (chunk.length > 8 * 1024 * 1024) this.destroy();
    else {
      const reply = JSON.parse(chunk.toString());
      done();
      if (reply.id === 0) initialized.resolve(reply.result);
    }
  } });
  const running = runRoutedStdio({ args: [nativeFixture, "app-server"], input, output, env: {
    HOME: home, CODEX_HOME: home, PATH: process.env.PATH, TEST_CCODEX_NATIVE_PROCESS: "test-only",
    CCODEX_NATIVE_CLI: process.execPath, CCODEX_GATEWAY_CONNECTION: file,
  } });
  t.after(async () => {
    input.end(); output.destroy();
    try { await running; } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  const timeout = AbortSignal.timeout(5000);
  const pending = new Promise((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true }));
  writeMessage(input, { id: 0, method: "initialize", params: {} });
  assert.equal((await Promise.race([initialized.promise, pending])).userAgent, "native-fixture");
  writeMessage(input, { id: 1, method: "thread/resume", params: { threadId: "fixture-large-history", excludeTurns: false } });
  assert.equal(await Promise.race([running, pending]), 1);
  assert.equal(output.destroyed, true);
  // Caller-owned stdin is still open; an output disconnect initiated the exit.
  assert.equal(input.writableEnded, false);
});


for (const listen of [["--listen", "stdio://"], ["--listen=stdio://"]]) test(`internal app-server ${listen.join(" ")} routes protocol without registering a Desktop host`, { timeout: 12000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rt-helper-"));
  const config = { home, endpoint: path.join(home, "s"), token: randomUUID(), generation: "fixture", spine: { mcp: false, eventTap: false } };
  const gateway = await startGateway({ ...config, engines: new Map(), defaultEngine: "fixture" });
  const file = path.join(home, "connection.json"); fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const child = spawn(process.execPath, [frontend, nativeFixture, "app-server", ...listen], { env: { HOME: home, PATH: process.env.PATH, TEST_CCODEX_NATIVE_PROCESS: "test-only", CCODEX_NATIVE_CLI: process.execPath, CCODEX_GATEWAY_CONNECTION: file }, stdio: ["pipe", "pipe", "pipe"] });
  const peer = new RpcPeer(message => writeMessage(child.stdin, message));
  readMessages(child.stdout, message => peer.receive(message)); child.stderr.resume();
  const exited = new Promise(resolve => child.once("exit", resolve));
  let socket; const control = new RpcPeer(message => writeMessage(socket, message));
  t.after(async () => { socket?.destroy(); control.close(); child.stdin.end(); const timer = setTimeout(() => child.kill("SIGKILL"), 4000); try { await exited; } finally { clearTimeout(timer); peer.close(); await gateway.close(); fs.rmSync(home, { recursive: true, force: true }); } });
  assert.equal((await peer.request("initialize", { clientInfo: { name: "node_repl", version: "1" } })).userAgent, "native-fixture");
  assert.ok((await peer.request("model/list", {})).data.some(model => model.model === "native-model"));
  socket = await connectGateway(config, message => control.receive(message)); await control.request("initialize", {});
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual((await control.request("diy/host/status", {})).bindings, [], "headless helpers must not advertise Squad/switch capabilities or a fake Desktop PID");
});
