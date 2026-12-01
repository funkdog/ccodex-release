import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { attachConnection, connectGateway, writeMessage } from "../gateway/ipc.mjs";
import { nativeEnvironment, startNativePeer, validateNativeCommand } from "../gateway/native-peer.mjs";
import { RpcPeer } from "../gateway/rpc-peer.mjs";

test("Windows native CLI environment removes all case variants of the routing and debug overrides", () => {
  const profile = "C:\\existing-codex";
  const inherited = { Codex_Home: profile, Path: "C:\\Windows", CodeX_Cli_Path: "shim", ccodeX_GATEWAY_CONNECTION: "private",
    codeX_app_server_force_cli: "1", Electron_Run_As_Node: "1", Node_Options: "override", ccodeX_router_depth: "1" };
  assert.deepEqual(nativeEnvironment(inherited, "win32"), { Codex_Home: profile, Path: inherited.Path });
  assert.equal(inherited.CodeX_Cli_Path, "shim");
  assert.deepEqual(nativeEnvironment(inherited, "darwin"), inherited);
  if (process.platform === "win32") {
    assert.throws(() => validateNativeCommand(process.execPath, { ccodeX_Router_Depth: "1" }), /Recursive/);
    assert.throws(() => validateNativeCommand(process.execPath, { CodeX_Cli_Path: process.execPath }), /point back/);
  }
});

test("shared IPC authenticates, drains and reopens on a Windows named pipe or Unix socket", { timeout: 12_000 }, async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "cc-wip-"));
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\mycodex-test-${randomUUID()}` : path.join(home, "s");
  const config = { endpoint, token: randomUUID(), generation: randomUUID() };
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    attachConnection(socket, { ...config, handle: async method => ({ method }), onClose: () => sockets.delete(socket) });
  });
  const listen = () => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => { server.off("error", reject); resolve(); });
  });
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  };
  t.after(async () => { try { await close(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const initialize = async () => {
    let socket;
    const peer = new RpcPeer(message => writeMessage(socket, message));
    try {
      socket = await connectGateway(config, message => peer.receive(message));
      assert.deepEqual(await peer.request("initialize", {}, { timeoutMs: 2000 }), { method: "initialize" });
    } finally { socket?.destroy(); peer.close(); }
  };
  await listen();
  await assert.rejects(connectGateway({ ...config, token: randomUUID() }), /closed|ECONNRESET/);
  await assert.rejects(connectGateway({ ...config, generation: randomUUID() }), /closed|ECONNRESET/);
  await initialize();
  await close();
  await listen();
  await initialize();
});

const realCli = process.platform === "win32" && process.arch === "x64" ? process.env.MYCODEX_TEST_WINDOWS_CODEX_EXE : undefined;
test("installed standalone Windows CLI initializes shared stdio with a temporary profile", {
  skip: realCli ? false : "Requires Windows x64 and MYCODEX_TEST_WINDOWS_CODEX_EXE.",
  timeout: 20_000,
}, async t => {
  assert.ok(path.isAbsolute(realCli) && /\.exe$/i.test(realCli), "Use the absolute independently installed Codex CLI .exe.");
  const home = mkdtempSync(path.join(os.tmpdir(), "cc-wcli-"));
  let native;
  t.after(async () => { try { await native?.dispose(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, CODEX_HOME: home,
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, TEMP: home, TMP: home };
  const version = execFileSync(realCli, ["--version"], { cwd: home, env, encoding: "utf8", windowsHide: true, timeout: 4000 });
  assert.match(version, /codex(?:-cli)? \d+\.\d+/i);
  native = await startNativePeer({ executable: realCli, args: ["app-server", "--listen", "stdio://"], cwd: home, env, stderr: "ignore" });
  const initialized = await native.request("initialize", { clientInfo: { name: "mycodex_windows_cli_probe", version: "1" } }, { timeoutMs: 5000 });
  assert.match(initialized.userAgent, /codex/i);
  assert.equal(path.normalize(initialized.codexHome).toLowerCase(), path.normalize(home).toLowerCase());
  native.notify({ method: "initialized" });
  t.diagnostic(version.trim());
});
