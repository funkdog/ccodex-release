import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { connectGateway, readMessages, writeMessage } from "../gateway/ipc.mjs";
import { RpcPeer } from "../gateway/rpc-peer.mjs";
import { prepareWindowsPilotGateway, startWindowsPilotGateway } from "../platforms/windows/desktop-gateway.mjs";

const root = path.resolve(import.meta.dirname, "..");
const windows = process.platform === "win32";

function fixture(t, selection = { generation: "test-config", gateway: { engines: [], defaultEngine: null, spine: { mcp: true } } }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mycodex-wpg-"));
  const runs = [];
  t.after(async () => {
    try { await Promise.all(runs.map(run => run.close())); }
    finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const home = path.join(base, "profile");
  const inherited = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: home };
  const directory = fs.mkdtempSync(path.join(base, "run-"));
  return { root, home, selection, nativeCli: process.execPath, inherited, directory, runs };
}

function start(options) {
  return (windows ? prepareWindowsPilotGateway(options) : startWindowsPilotGateway(options)).then(gateway => {
    options.runs.push(gateway);
    return gateway;
  });
}

const readConfig = file => JSON.parse(fs.readFileSync(file, "utf8"));
const refuse = /closed|ECONNREFUSED|ECONNRESET/;

async function request(config, method, params = {}) {
  let socket;
  const peer = new RpcPeer(value => writeMessage(socket, value));
  try {
    socket = await connectGateway(config, value => peer.receive(value));
    socket.on("close", () => peer.close());
    const initialized = await peer.request("initialize", { clientInfo: { name: "windows-pilot-test", version: "1" } }, { timeoutMs: 2000 });
    return method === "initialize" ? initialized : await peer.request(method, params, { timeoutMs: 2000 });
  } finally {
    socket?.destroy();
    peer.close();
  }
}

test("Windows pilot entry refuses non-Windows without touching the supplied profile", { skip: windows }, async t => {
  const options = fixture(t);
  await assert.rejects(prepareWindowsPilotGateway(options), /requires Windows/);
  assert.equal(fs.existsSync(options.home), false);
});

test("two Windows pilot gateways use separate capabilities, and close only their own listener and files", { timeout: 30_000 }, async t => {
  const first = await start(fixture(t));
  const second = await start(fixture(t));
  const config = readConfig(first.connectionFile);
  const other = readConfig(second.connectionFile);
  assert.match(config.endpoint, /^127\.0\.0\.1:[1-9]\d*$/);
  assert.notEqual(config.endpoint, other.endpoint);
  assert.notEqual(config.token, other.token);
  assert.notEqual(config.generation, other.generation);
  assert.equal(config.configGeneration, "test-config");
  assert.equal(path.dirname(first.connectionFile), first.directory);
  for (const name of ["squad-client.json", "squad-worker-client.json"]) {
    assert.equal(readConfig(path.join(first.directory, name)).transport, config.transport);
    assert.equal(fs.existsSync(path.join(config.home, ".mycodex", name)), false);
  }
  await request(config, "initialize");
  const worker = readConfig(path.join(first.directory, "squad-worker-client.json"));
  await request(worker, "initialize");
  await assert.rejects(request(worker, "thread/list"), /cannot perform/);
  await assert.rejects(connectGateway({ ...config, token: randomUUID() }), refuse);
  await assert.rejects(connectGateway({ ...config, generation: randomUUID() }), refuse);
  await Promise.all([first.close(), first.close()]);
  assert.equal(fs.existsSync(first.directory), false);
  assert.equal(fs.existsSync(config.home), true);
  await assert.rejects(connectGateway(config), refuse);
  await request(other, "initialize");
});

test("startup fails with an unavailable configured SDK and cleans up only the run", { timeout: 30_000 }, async t => {
  const options = fixture(t, { generation: "bad-config", gateway: { defaultEngine: "external", engines: [
    { id: "external", adapter: "claude-code", sdkPath: path.join(os.tmpdir(), randomUUID(), "missing.mjs") },
  ] } });
  const sentinel = path.join(path.dirname(options.directory), "preserve");
  fs.writeFileSync(sentinel, "preserve");
  await assert.rejects(startWindowsPilotGateway(options), /engine configuration/);
  assert.equal(fs.existsSync(options.directory), false);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "preserve");
});

test("a second gateway cannot write the same profile while its current child is running", { timeout: 30_000 }, async t => {
  const options = fixture(t);
  const first = await start(options);
  const second = { ...fixture(t), home: options.home };
  await assert.rejects(startWindowsPilotGateway(second), /profile ownership/);
  assert.equal(fs.existsSync(second.directory), false);
  await request(readConfig(first.connectionFile), "initialize");
  await first.close();
  assert.equal(fs.existsSync(path.join(options.home, "desktop-launch.lock")), false);
  const reopened = await start({ ...options, directory: fs.mkdtempSync(path.join(path.dirname(options.directory), "run-")) });
  await request(readConfig(reopened.connectionFile), "initialize");
});

test("the client refuses a counterfeit listener and never sends its capability", { timeout: 10_000 }, async t => {
  let reply, socket;
  const listener = net.createServer(connection => {
    socket = connection;
    connection.on("error", () => {});
    writeMessage(connection, { hello: 2, nonce: randomBytes(32).toString("hex") });
    readMessages(connection, message => {
      reply = message;
      writeMessage(connection, { hello: 2, proof: message.proof }); // Reflect the client's proof.
    }, () => connection.destroy());
  });
  t.after(async () => {
    socket?.destroy();
    if (listener.listening) await new Promise(resolve => listener.close(resolve));
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const token = randomBytes(32).toString("hex");
  await assert.rejects(connectGateway({ endpoint: `127.0.0.1:${listener.address().port}`,
    transport: "loopback-hmac", token, generation: "synthetic" }), /Unexpected gateway identity/);
  assert.deepEqual(Object.keys(reply).sort(), ["hello", "nonce", "proof"]);
  assert.notEqual(reply.proof, token);
  await assert.rejects(connectGateway({ endpoint: "0.0.0.0:5000",
    transport: "loopback-hmac", token, generation: "synthetic" }), /Invalid gateway loopback endpoint/);
});

test("launcher death revokes its child listener and private files", { timeout: 30_000 }, async t => {
  const options = fixture(t);
  const entry = new URL("../platforms/windows/desktop-gateway.mjs", import.meta.url).href;
  const launcher = spawn(process.execPath, ["--input-type=module", "-e", `
    import { ${windows ? "prepareWindowsPilotGateway" : "startWindowsPilotGateway"} as start } from ${JSON.stringify(entry)};
    const { directory, connectionFile } = await start(JSON.parse(process.argv[1]));
    process.send({ directory, connectionFile });
  `, JSON.stringify({ root, home: options.home, selection: options.selection, nativeCli: process.execPath, directory: options.directory })],
  { env: { ...process.env, HOME: options.home, CODEX_HOME: options.home },
    stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  const exited = once(launcher, "exit");
  t.after(async () => {
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill();
    await exited;
  });
  const binding = await Promise.race([once(launcher, "message").then(([value]) => value),
    exited.then(() => { throw new Error("Test launcher exited before gateway readiness."); })]);
  const config = readConfig(binding.connectionFile);
  await request(config, "initialize");
  launcher.kill("SIGKILL");
  await exited;
  const deadline = Date.now() + 10_000;
  const lock = path.join(options.home, "desktop-launch.lock");
  while ((fs.existsSync(binding.directory) || fs.existsSync(lock)) && Date.now() < deadline) await delay(25);
  assert.equal(fs.existsSync(binding.directory), false);
  await assert.rejects(connectGateway(config), refuse);
  assert.equal(fs.existsSync(lock), false);
});

test("routed stdio preserves native configuration, filters external models and falls back to the native catalog offline", { timeout: 30_000 }, async t => {
  const options = fixture(t);
  const sdkPath = path.join(path.dirname(options.directory), "fixture-sdk.mjs");
  fs.writeFileSync(sdkPath, `
    export function query() {
      return { supportedModels: async () => [{ value: "approved" }, { value: "excluded" }],
        close() {}, async *[Symbol.asyncIterator]() { yield { type: "result", subtype: "success", result: "fixture" }; } };
    }
  `);
  options.selection.gateway = { engines: [{ id: "claude", adapter: "claude-code", sdkPath, enabledModels: ["approved"] }], defaultEngine: "claude" };
  const gateway = await start(options);
  const nativeHome = fs.mkdtempSync(path.join(path.dirname(options.directory), "native-"));
  const child = spawn(process.execPath, [path.join(root, "gateway", "routed-stdio.mjs"),
    path.join(import.meta.dirname, "fixtures", "native-app-server.mjs"), "app-server"],
  { env: { ...options.inherited, CCODEX_ROUTER_DEPTH: "", CODEX_HOME: nativeHome, CODEX_CLI_PATH: "fixture-shim",
    CCODEX_GATEWAY_CONNECTION: gateway.connectionFile, CCODEX_NATIVE_CLI: process.execPath, TEST_CCODEX_NATIVE_PROCESS: "test-only" },
  stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const peer = new RpcPeer(message => writeMessage(child.stdin, message));
  readMessages(child.stdout, message => peer.receive(message), error => peer.close(error));
  child.stdin.on("error", error => peer.close(error));
  const exited = once(child, "close").finally(() => peer.close());
  let complete;
  const completion = new Promise(resolve => { complete = resolve; });
  peer.onNotification = message => { if (message.method === "turn/completed") complete(message.params.turn); };
  try {
    const init = await peer.request("initialize", { clientInfo: { name: "pilot-fixture", version: "1" } }, { timeoutMs: 5000 });
    assert.equal(init.codexHome, nativeHome);
    assert.deepEqual(await peer.request("fixture/environment", {}), { codeHome: nativeHome, home: options.home, cliOverride: null, connection: null });
    const models = await peer.request("model/list", {});
    assert.deepEqual(models.data.map(model => model.model), ["native-model", "mycodex/claude/approved"]);
    const { thread } = await peer.request("thread/start", { model: "mycodex/claude/approved", cwd: nativeHome });
    await peer.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "fixture" }] });
    const timeout = AbortSignal.timeout(5000);
    const turn = await Promise.race([completion, once(timeout, "abort").then(() => { throw new Error("External fixture turn did not complete."); })]);
    assert.equal(turn.status, "completed");
    const read = await peer.request("thread/read", { threadId: thread.id });
    assert.equal(read.thread.turns[0].items.at(-1).text, "fixture");
    await gateway.close();
    const offline = await peer.request("model/list", {});
    assert.deepEqual(offline.data.map(model => model.model), ["native-model"]);
    await assert.rejects(peer.request("thread/read", { threadId: thread.id }));
    assert.deepEqual(fs.readdirSync(nativeHome), []);
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); }, 6000);
    try { await exited; } finally { clearTimeout(timer); }
  }
});

test("Windows creates capability files under a non-inherited owner-only directory ACL", { skip: !windows, timeout: 30_000 }, async t => {
  const gateway = await start(fixture(t));
  const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = `
    $ErrorActionPreference = 'Stop'
    $file = $env:MYCODEX_TEST_CONNECTION_FILE
    $dir = [System.IO.Directory]::GetAccessControl([System.IO.Path]::GetDirectoryName($file))
    $acl = [System.IO.File]::GetAccessControl($file)
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    if (!$dir.AreAccessRulesProtected -or $rules.Count -ne 1 -or !$rules[0].IsInherited -or
        !$rules[0].IdentityReference.Equals($user) -or $rules[0].FileSystemRights -ne 'FullControl') { exit 1 }
  `;
  execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    { env: { ...process.env, MYCODEX_TEST_CONNECTION_FILE: gateway.connectionFile }, windowsHide: true, timeout: 10_000 });
});
