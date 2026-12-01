import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { readMessages } from "../../gateway/ipc.mjs";
import { runRoutedStdio } from "../../gateway/routed-stdio.mjs";

const prefix = "CCODEX_WINDOWS_PILOT_";

/** Observe only an initialize request and the matching successful native reply. */
export async function runWindowsPilotFrontend({ args = process.argv.slice(2), env = process.env,
  input = process.stdin, output = process.stdout, shimPid = process.ppid, run = runRoutedStdio } = {}) {
  const marker = env[prefix + "MARKER"];
  const nonce = env[prefix + "NONCE"];
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith(prefix)));
  const routed = () => run({ args, env: childEnv, input, output });
  if (!args.includes("app-server") || args.some(arg =>
    ["--version", "-V", "--print-startup-config", "--startup-sign-out"].includes(arg))) return routed();
  if (typeof marker !== "string" || !path.isAbsolute(marker) || !/^[0-9a-f-]{36}$/i.test(nonce || "") || !Number.isSafeInteger(shimPid) || shimPid <= 0)
    throw new Error("Missing private pilot handshake binding.");

  let initializeId, sent = false;
  const observed = new PassThrough();
  const stopReading = readMessages(observed, message => {
    if (message?.method === "initialize" && (typeof message.id === "string" || Number.isSafeInteger(message.id))) initializeId ??= message.id;
  }, () => {});
  // The router attaches its reader after starting the native peer. Consume the
  // inherited pipe lazily so the first initialize frame is never read early.
  const data = chunk => {
    if (initializeId === undefined) observed.write(chunk);
    if (!source.push(chunk)) input.pause();
  };
  const end = () => source.push(null);
  const fail = error => source.destroy(error);
  let reading = false;
  const source = new Readable({
    read() {
      if (!reading) {
        reading = true;
        input.once("end", end).once("error", fail).on("data", data);
        if (input.readableEnded) end();
      } else input.resume();
    },
  });
  const destination = new Writable({
    write(chunk, encoding, done) {
      output.write(chunk, encoding, error => {
        if (!error && !sent && initializeId !== undefined) {
          // Routed stdio sends one JSON line per write. Only an acknowledged
          // native initialize response can yield a marker.
          try {
            const reply = JSON.parse(chunk.toString("utf8"));
            if (reply?.id === initializeId && typeof reply.result?.userAgent === "string" && !reply.error) {
              fs.writeFileSync(marker, JSON.stringify({ nonce, shimPid }), { flag: "wx", mode: 0o600 });
              sent = true;
            }
          } catch (cause) {
            if (cause.code === "EEXIST") sent = true;
            else process.stderr.write("MyCodex Windows pilot: native handshake marker could not be recorded.\n");
          }
        }
        done(error);
      });
    },
  });
  destination.on("error", fail);
  output.on("error", fail);
  try { return await run({ args, env: childEnv, input: source, output: destination }); }
  finally {
    if (reading) input.off("data", data).off("end", end).off("error", fail).pause();
    output.off("error", fail);
    stopReading(); observed.destroy(); source.destroy(); destination.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = await runWindowsPilotFrontend(); }
  catch {
    process.stderr.write("MyCodex Windows pilot: routed CLI could not be initialized.\n");
    process.exitCode = 1;
  }
}
