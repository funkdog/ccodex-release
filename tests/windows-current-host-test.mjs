import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { inspectWindowsCurrentHost } from "../platforms/windows/current-host.mjs";

const root = path.resolve(import.meta.dirname, "..");
const family = "OpenAI.Codex_2p2nqsd0c76g0";
const fullName = "OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0";
const location = `C:\\Program Files\\WindowsApps\\${fullName}`;
const executable = `${location}\\app\\ChatGPT.exe`;
const aumid = `${family}!App`;
const packageEntry = {
  family, fullName, location, architecture: "X64", version: "26.1120.6357.0", status: "Ok",
  publisher: "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B", signatureKind: "Store", developmentMode: false,
  app: { executable: "app/ChatGPT.exe", entryPoint: "Windows.FullTrustApplication",
    aliases: [{ name: "chatgpt-desktop.exe", executable: "", entryPoint: "" }] },
  cliAccess: "readable", archiveAccess: "access-denied",
};
const running = { pid: 42, lifetime: "windows:638928595801234567", executable, fullName, aumid };
const evidence = { schemaVersion: 1, osArchitecture: "X64", productType: "WinNT", packages: [packageEntry],
  processes: [running], unreadableProcesses: 0, aliasPresent: true };
const inspect = (raw = evidence, options = {}) => inspectWindowsCurrentHost({
  platform: "win32", release: "10.0.26100", collect: () => raw, ...options,
});

test("Windows inspection correlates MSIX registration, the declared alias and a running process", () => {
  const result = inspect(evidence, { appPath: location.toLowerCase() });
  assert.equal(result.status, "activation-unvalidated");
  assert.equal(result.activationReady, false);
  assert.equal(result.launchPerformed, false);
  assert.equal(result.package.fullName, fullName);
  assert.equal(result.aumid, aumid);
  assert.equal(result.alias.state, "present-unverified");
  assert.deepEqual(result.running, [{ pid: 42, lifetime: running.lifetime, executable, aumid }]);
  assert.equal(result.processState, "matching-observed");
  assert.equal(result.observedBundledCliCount, 0);
  assert.equal(result.bundledCli.access, "readable");
  assert.equal(result.archive.access, "access-denied");
});

test("name-only, developer, incomplete and ambiguous registrations fail closed", () => {
  assert.equal(inspect({ ...evidence, packages: [] }).status, "package-not-registered");
  for (const changed of [
    { family: "OpenAI.Codex_other" }, { signatureKind: "Developer" }, { developmentMode: true },
    { status: "Tampered" }, { publisher: "CN=Someone Else" }, { fullName: "OpenAI.Codex_win32" },
    { location: "\\\\machine\\share" },
  ]) assert.equal(inspect({ ...evidence, packages: [{ ...packageEntry, ...changed }] }).status, "package-identity-unverified");
  assert.equal(inspect({ ...evidence, packages: [packageEntry, packageEntry] }).status, "package-ambiguous");
  assert.equal(inspect(evidence, { appPath: `${location}-lookalike` }).status, "configured-path-mismatch");
});

test("Windows scope, version and manifest checks cannot authorize activation", () => {
  assert.equal(inspect(evidence, { release: "10.0.19045" }).status, "unsupported-windows");
  assert.equal(inspect({ ...evidence, osArchitecture: "Arm64" }).status, "unsupported-windows");
  assert.equal(inspect({ ...evidence, productType: "ServerNT" }).status, "unsupported-windows");
  const withPackage = changed => inspect({ ...evidence, packages: [{ ...packageEntry,
    location: path.win32.join(path.win32.dirname(location), changed.fullName ?? fullName), ...changed }] });
  assert.equal(withPackage({ version: "27.1.2.0", fullName: fullName.replace("26.1120.6357.0", "27.1.2.0") }).status, "package-version-unverified");
  assert.equal(withPackage({ architecture: "Arm64", fullName: fullName.replace("_x64_", "_arm64_") }).status, "unsupported-package-architecture");
  assert.equal(withPackage({ app: null }).status, "manifest-unreadable");
  for (const app of [
    { ...packageEntry.app, entryPoint: "Windows.PartialTrustApplication" },
    { ...packageEntry.app, executable: "app/../app/ChatGPT.exe" },
    { ...packageEntry.app, aliases: [{ name: "chatgpt-desktop.exe", executable: "app/other.exe" }] },
  ]) assert.equal(withPackage({ app }).status, "unsupported-manifest");
  assert.equal(inspect({ ...evidence, aliasPresent: false }).alias.state, "not-observed");
});

test("a copied image, stale package, mismatched App ID and denied query are not verified process identities", () => {
  const report = inspect({ ...evidence, processes: [
    { ...running, pid: 71, executable: "D:\\Unpackaged\\ChatGPT.exe", fullName: null },
    { ...running, pid: 72, fullName: fullName.replace("26.1120.6357.0", "26.1117.4957.0") },
    { ...running, pid: 73, executable: `${location}\\app\\Codex.exe` },
    { ...running, pid: 74, aumid: `${family}!OtherApp` },
    { ...running, pid: 75, executable: `${location}\\app\\resources\\codex.exe` },
  ], unreadableProcesses: 1 });
  assert.deepEqual(report.running, []);
  assert.equal(report.processState, "indeterminate");
  assert.equal(report.unresolvedProcessCount, 4);
  assert.equal(report.observedBundledCliCount, 1);
  assert.ok(!JSON.stringify(report).includes("Unpackaged"));
  assert.equal(inspect({ ...evidence, processes: [], unreadableProcesses: 0 }).processState, "none-observed");
  assert.equal(inspect({ ...evidence, processes: [{ ...running, aumid: null }] }).processState, "indeterminate");
  assert.throws(() => inspect({ ...evidence, processes: [null] }), { code: "WINDOWS_HOST_PROBE_FAILED" });
});

test("the source CLI provides a config-free diagnostic", () => {
  const result = spawnSync(process.execPath, [path.join(root, "bridge", "desktop-launch.mjs"), "--inspect-windows-host"], {
    encoding: "utf8", timeout: 40_000, env: { ...process.env, CCODEX_DESKTOP_CONFIG: "must-not-read.json" },
  });
  if (process.platform === "win32") {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).activationReady, false);
  } else {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /requires Windows/);
  }
});

test("a configured Windows current host can be inspected and cannot prepare or activate", async () => {
  const { launchDesktop } = await import("../bridge/desktop-launch.mjs");
  const selection = { host: "current", mode: "app-server-gateway", desktopApp: executable,
    id: "fixture", generation: "fixture", arguments: [], inspectOnly: true };
  const forbidden = () => assert.fail("Windows inspection invoked a launch or profile operation.");
  let inspections = 0;
  const options = { platform: "win32", selection, start: forbidden, selectRuntime: forbidden,
    preflight: forbidden, repair: forbidden, allocatePort: forbidden, inspectHost: forbidden,
    inspectWindowsHost: args => { inspections++; return inspect(evidence, args); } };
  const result = await launchDesktop(options);
  assert.equal(result.instanceId, "fixture");
  assert.equal(result.status, "activation-unvalidated");
  for (const phase of [{ activate: true }, { prepareOnly: true }, {}]) {
    await assert.rejects(launchDesktop({ ...options, selection: { ...selection, inspectOnly: false, ...phase } }),
      { code: "WINDOWS_HOST_ACTIVATION_UNVALIDATED" });
  }
  await assert.rejects(launchDesktop({ arguments: ["--inspect-windows-host", "--activate"] }), /standalone diagnostic/);
  assert.equal(inspections, 1);
});
