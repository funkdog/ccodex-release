import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { windowsSystemEnvironment } from "../../bridge/windows-system-environment.mjs";

const family = "OpenAI.Codex_2p2nqsd0c76g0";
const publisher = "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B";
const observedVersion = "26.1120.6357.0";
const entry = "app\\ChatGPT.exe";
const alias = "chatgpt-desktop.exe";
const aumid = `${family}!App`;
const probe = fileURLToPath(new URL("./inspect-current-host.ps1", import.meta.url));
const equals = (a, b) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
export const sameWindowsPilotPath = (a, b) => absoluteDrivePath(a) && absoluteDrivePath(b) &&
  equals(path.win32.normalize(a).replace(/\\+$/, ""), path.win32.normalize(b).replace(/\\+$/, ""));
const samePath = sameWindowsPilotPath;

function absoluteDrivePath(value) {
  return typeof value === "string" && /^[a-z]:[\\/][^:*?"<>|\x00-\x1f]+$/i.test(value);
}

function collectWindowsEvidence(shimPid) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  const env = windowsSystemEnvironment();
  const shell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", probe,
    ...(shimPid ? ["-PilotShimPid", String(shimPid)] : [])], {
    encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 256 * 1024, env,
  });
  if (result.status !== 0 || result.error) {
    const reason = result.error?.code || result.stderr?.trim().split(/\r?\n/).at(-1) || "system probe failed";
    throw new Error(`${reason.slice(0, 300)}`);
  }
  return JSON.parse(result.stdout);
}

function readEvidence(collect) {
  try {
    const raw = collect();
    if (raw?.schemaVersion !== 1 || typeof raw.osArchitecture !== "string" || typeof raw.productType !== "string" ||
        !Array.isArray(raw.packages) || !raw.packages.every(item => item && typeof item === "object") ||
        !Array.isArray(raw.processes) || !raw.processes.every(item => item &&
          Number.isSafeInteger(item.pid) && item.pid > 0 &&
          item.fullName !== undefined && (item.fullName === null || typeof item.fullName === "string")) ||
        !Number.isSafeInteger(raw.unreadableProcesses) || raw.unreadableProcesses < 0 ||
        (typeof raw.aliasPresent !== "boolean" && raw.aliasPresent !== null)) {
      throw new Error("Unexpected registration/process evidence.");
    }
    return raw;
  } catch (error) {
    throw Object.assign(new Error(`Windows host inspection failed: ${error.message}`), { code: "WINDOWS_HOST_PROBE_FAILED" });
  }
}

function installedIdentity(item) {
  return equals(item.family, family) && equals(item.publisher, publisher) &&
    equals(item.signatureKind, "Store") && equals(item.status, "Ok") && item.developmentMode === false &&
    /^\d+(?:\.\d+){3}$/.test(item.version) && /^(?:x64|arm64|x86|neutral)$/i.test(item.architecture) &&
    equals(item.fullName, `OpenAI.Codex_${item.version}_${item.architecture}__2p2nqsd0c76g0`) &&
    absoluteDrivePath(item.location) && equals(path.win32.basename(item.location), item.fullName);
}

function expectedManifest(app) {
  const entryImage = value => typeof value === "string" && equals(value.replaceAll("/", "\\"), entry);
  if (!entryImage(app.executable) ||
      !equals(app.entryPoint, "Windows.FullTrustApplication") || !Array.isArray(app.aliases)) return false;
  const entries = app.aliases.filter(item => equals(item?.name, alias));
  if (entries.length !== 1) return false;
  const declared = entries[0];
  return (!declared.executable || entryImage(declared.executable)) &&
    (!declared.entryPoint || equals(declared.entryPoint, app.entryPoint));
}

/** Collect evidence for the registered package. No result enables Desktop activation. */
export function inspectWindowsCurrentHost({ appPath, platform = process.platform, release = os.release(),
  collect = collectWindowsEvidence, pilot = false, shimPid } = {}) {
  if (platform !== "win32") throw Object.assign(new Error("Windows host inspection requires Windows."), { code: "WINDOWS_HOST_UNSUPPORTED" });
  if (shimPid !== undefined && (!pilot || !Number.isSafeInteger(shimPid) || shimPid < 1 || shimPid > 2147483647))
    throw new Error("Invalid Windows pilot shim process id.");
  const raw = readEvidence(() => collect(shimPid));
  const result = { schemaVersion: 1, host: "current", platform, inspectionOnly: true, activationReady: false,
    launchPerformed: false, windows: { release, architecture: raw.osArchitecture, productType: raw.productType } };
  const report = (status, detail) => ({ ...result, status, detail });
  const build = /^10\.0\.(\d+)$/.exec(release);
  if (!build || Number(build[1]) < 22000 || !equals(raw.osArchitecture, "x64") || !equals(raw.productType, "WinNT"))
    return report("unsupported-windows", "Windows 11 x64 is the target; ARM64 and other Windows editions require separate validation.");
  if (!raw.packages.length) return report("package-not-registered", "The current user has no registered OpenAI.Codex MSIX main package.");
  if (raw.packages.length !== 1) return report("package-ambiguous", "More than one OpenAI.Codex main registration was observed.");
  const [item] = raw.packages;
  if (!installedIdentity(item)) return report("package-identity-unverified", "Expected a healthy, Store-signed OpenAI.Codex registration from the known publisher.");
  result.package = { family: item.family, fullName: item.fullName, version: item.version, architecture: item.architecture,
    signatureKind: item.signatureKind, publisher: item.publisher, location: item.location };
  if (!equals(item.architecture, "x64")) return report("unsupported-package-architecture", "The registered package is outside the x64 validation scope.");
  if (!item.app) return report("manifest-unreadable", "The installed package did not expose a unique App manifest entry.");
  if (!expectedManifest(item.app)) return report("unsupported-manifest", "The installed manifest differs from the observed full-trust entry and execution alias.");

  const executable = path.win32.join(item.location, entry);
  if (appPath !== undefined && !samePath(appPath, item.location) && !samePath(appPath, executable))
    return report("configured-path-mismatch", "The configured desktopApp does not match the registered package location or entry executable.");
  result.executable = executable;
  result.aumid = aumid;
  result.alias = { name: alias, scope: "package-family",
    state: raw.aliasPresent === null ? "unreadable" : raw.aliasPresent ? "present-unverified" : "not-observed" };
  const access = state => ["readable", "missing", "access-denied", "unreadable"].includes(state) ? state : "unreadable";
  result.bundledCli = { path: path.win32.join(item.location, "app", "resources", "codex.exe"), access: access(item.cliAccess) };
  result.archive = { path: path.win32.join(item.location, "app", "resources", "app.asar"), access: access(item.archiveAccess) };
  result.running = [];
  result.observedBundledCliCount = 0;
  result.unresolvedProcessCount = raw.unreadableProcesses;
  for (const candidate of raw.processes) {
    if (!/^OpenAI\.Codex_.+_2p2nqsd0c76g0$/i.test(candidate.fullName || "")) continue;
    const packageMatches = equals(candidate.fullName, item.fullName) && /^windows:[1-9]\d+$/.test(candidate.lifetime);
    if (packageMatches && equals(candidate.aumid, aumid) && samePath(candidate.executable, executable)) {
      result.running.push({ pid: candidate.pid, lifetime: candidate.lifetime, executable, aumid });
    } else if (packageMatches && samePath(candidate.executable, result.bundledCli.path)) {
      result.observedBundledCliCount++;
    } else {
      result.unresolvedProcessCount++;
    }
  }
  result.processState = result.unresolvedProcessCount ? "indeterminate" : result.running.length ? "matching-observed" : "none-observed";
  if (pilot) {
    result.nonElevated = raw.elevated === false;
    result.alias.path = raw.aliasPath;
    result.alias.packageLink = raw.aliasPackageLink === true;
    result.shimLineage = raw.shimLineage ?? null;
  }
  if (item.version !== observedVersion) return report("package-version-unverified", "The installed version differs from the x64 package observed in the public distribution.");
  return report("activation-unvalidated", "The public package layout was observed. The explicit pilot requires new-host identity and a native CLI handshake.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 2) throw new Error("Windows host inspection takes no arguments.");
    console.log(JSON.stringify(inspectWindowsCurrentHost(), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
