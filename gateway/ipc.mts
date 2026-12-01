import "../tools/typescript-runtime.mjs";
import type { Readable, Writable } from "node:stream";
import type { RpcMessage, RpcId, AppParams, AppPayload, Answers, GatewayParams, GatewayConnection, ConnectionConfig } from "./contracts.mjs";
import net from "node:net";
import { randomUUID } from "node:crypto";

const maxFrame = 8 * 1024 * 1024;
const maxPendingRegular = maxFrame * 2;
// The official app-server can return full native histories in a single reply.
// Only the routed Desktop's native response path opts into this budget.
export const maxNativeResponseFrame = 256 * 1024 * 1024;
const desktopWrites = new WeakMap<Writable, { regularBytes: number; largePending: boolean }>();
/** Line framing shared by stdio and private IPC. No process-global request IDs. */
export function readMessages<P = AppParams, R = AppPayload>(stream: Readable, receive: (message: RpcMessage<P, R> & { hello?: number; token?: string; generation?: string }) => void, fail: (error: unknown) => void, { maxFrameBytes = maxFrame }: { maxFrameBytes?: number } = {}) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1 || maxFrameBytes > maxNativeResponseFrame) throw new Error("Invalid RPC frame budget.");
  let parts: Buffer[] = [];
  let size = 0;
  const data = (chunk: Buffer | string) => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      const part = bytes.subarray(start, end);
      size += part.length;
      if (size > maxFrameBytes) { dispose(); fail(new Error("RPC frame exceeds limit.")); return; }
      if (part.length) parts.push(part);
      if (newline < 0) return;
      start = end + 1;
      if (!size) continue;
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
      parts = []; size = 0;
      try { receive(JSON.parse(line.toString("utf8"))); }
      catch (cause) { dispose(); fail(cause instanceof Error ? cause : new Error(String(cause))); return; }
    }
  };
  const dispose = () => { stream.off("data", data); parts = []; size = 0; };
  stream.on("data", data);
  return dispose;
}

export function writeMessage(stream: Writable, value: unknown, callback?: () => void, maxFrameBytes = maxFrame) {
  const bytes = JSON.stringify(value) + "\n";
  const size = Buffer.byteLength(bytes);
  if (size > maxFrameBytes) throw new Error("RPC frame exceeds limit.");
  if (maxFrameBytes <= maxFrame) {
    if (stream.writableLength > maxPendingRegular) throw new Error("RPC consumer is too slow.");
    stream.write(bytes, callback);
    return;
  }
  if (!stream.writable) throw new Error("RPC output is closed.");

  // Let ordinary replies queue behind one large history without granting
  // either lane additional capacity when the consumer stops reading.
  const pending = desktopWrites.get(stream) ?? { regularBytes: 0, largePending: false };
  const large = size > maxFrame;
  if (large && pending.largePending) throw new Error("An RPC large frame is already pending.");
  if (!large && pending.regularBytes + size > maxPendingRegular) throw new Error("RPC consumer is too slow.");
  if (large) pending.largePending = true;
  else pending.regularBytes += size;
  desktopWrites.set(stream, pending);
  const release = () => {
    if (large) pending.largePending = false;
    else pending.regularBytes -= size;
    if (!pending.largePending && pending.regularBytes === 0) desktopWrites.delete(stream);
  };
  try {
    stream.write(bytes, error => { release(); if (!error) callback?.(); });
  } catch (error) {
    release();
    throw error;
  }
}

export function attachConnection(socket: net.Socket, { token, generation, handle, onClose, afterReply, traceToken, hostToken, workerToken }: { token: string; generation: string; traceToken?: string; hostToken?: string; workerToken?: string; handle: (method: string, params: GatewayParams, connection: GatewayConnection) => Promise<unknown>; onClose: (connection: GatewayConnection) => void; afterReply?: (method: string, result: unknown) => void }) {
  let authenticated = false;
  let initialized = false;
  let closed = false;
  let role: "default" | "native-trace" | "native-host" | "squad-worker" = "default";
  const pending = new Map<RpcId, (error?: unknown, result?: Answers) => void>();
  const incoming = new Set();
  const send = (message: unknown) => { if (!closed) writeMessage(socket, message); };
  const connection: GatewayConnection = {
    get role() { return role; },
    get inFlight() { return incoming.size + pending.size; },
    send, get initialized() { return initialized; },
    request: (method, params, signal) => new Promise<Answers>((resolve, reject) => {
      if (closed || signal?.aborted) { reject(new Error(role === "native-host" ? "Native host connection is unavailable; reconcile previous delivery attempts." : "Desktop approval connection is unavailable.")); return; }
      const id = `gateway:${randomUUID()}`;
      const cleanup = () => { pending.delete(id); signal?.removeEventListener("abort", abort); clearTimeout(timer); };
      const finish = (error?: unknown, result?: Answers) => { cleanup(); error ? reject(error) : resolve(result!); };
      const abort = () => finish(new Error(role === "native-host" ? "Native host request interrupted; query delivery receipt before retrying." : "CLI request cancelled."));
      const timer = setTimeout(() => finish(new Error(role === "native-host" ? "Native host request timed out; query delivery receipt before retrying." : "Desktop approval timed out; no permission granted.")), 10 * 60 * 1000);
      timer.unref();
      pending.set(id, finish);
      signal?.addEventListener("abort", abort, { once: true });
      try { send({ id, method, params }); } catch (cause) { const error = cause instanceof Error ? cause : new Error(String(cause)); finish(error); }
    }),
  };
  const helloTimer = setTimeout(() => socket.destroy(), 5000);
  helloTimer.unref();
  readMessages(socket, message => {
    if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid RPC frame.");
    if (!authenticated) {
      if (message.hello !== 1 || !(message.token === token || traceToken && message.token === traceToken || hostToken && message.token === hostToken || workerToken && message.token === workerToken) || message.generation !== generation) { socket.destroy(); return; }
      if (message.token === traceToken) role = "native-trace";
      if (message.token === hostToken) role = "native-host";
      if (message.token === workerToken) role = "squad-worker";
      authenticated = true;
      clearTimeout(helloTimer);
      send({ hello: 1, generation });
      return;
    }
    if (!Object.hasOwn(message, "method")) {
      pending.get(message.id!)?.(message.error ? new Error(role === "native-host" ? "Native host request was rejected; reconcile any delivery before retrying." : "Desktop request was rejected.") : null, message.result as unknown as Answers);
      return;
    }
    if (!Object.hasOwn(message, "id")) return; // initialized and other notifications
    const id = message.id!;
    if (!(typeof id === "string" || Number.isSafeInteger(id)) || incoming.has(id)) throw new Error("Invalid or duplicate in-flight RPC ID.");
    incoming.add(id);
    Promise.resolve().then(async () => {
      if (message.method === "initialize") {
        if (initialized) throw new Error("Connection is already initialized.");
        initialized = true;
      } else if (!initialized) throw new Error("Initialize this connection first.");
      if (message.params != null && (typeof message.params !== "object" || Array.isArray(message.params))) throw new Error("Invalid RPC params.");
      return handle(message.method!, (message.params || {}) as GatewayParams, connection);
    }).then(result => { if (!closed) writeMessage(socket, { id, result }, () => afterReply?.(message.method!, result)); }, error => send({ id,
      error: { code: Number.isInteger(error.code) ? error.code : -32000, message: error.message } }))
      .catch(() => socket.destroy()).finally(() => incoming.delete(id));
  }, () => socket.destroy());
  socket.on("error", () => {});
  socket.once("close", () => {
    closed = true;
    clearTimeout(helloTimer);
    for (const finish of [...pending.values()]) finish(new Error(role === "native-host" ? "Native host disconnected; query delivery receipt before retrying." : "Desktop disconnected; permission was not granted."));
    onClose(connection);
  });
  return connection;
}

export async function connectGateway({ endpoint, token, generation }: Pick<ConnectionConfig, "endpoint" | "token" | "generation">, receive: (message: RpcMessage) => void = () => {}) {
  const socket = net.createConnection(endpoint);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("Gateway handshake timed out.")); }, 5000);
    const failed = (error: unknown) => { clearTimeout(timer); reject(error); };
    socket.once("error", failed);
    socket.once("close", () => failed(new Error("Gateway closed during handshake.")));
    let ready = false;
    readMessages(socket, message => {
      if (!ready) {
        if (message.hello !== 1 || message.generation !== generation) { socket.destroy(); failed(new Error("Unexpected gateway identity.")); return; }
        ready = true;
        clearTimeout(timer);
        socket.off("error", failed);
        socket.on("error", () => {});
        resolve();
      } else receive(message);
    }, error => { socket.destroy(); failed(error); });
    socket.once("connect", () => writeMessage(socket, { hello: 1, token, generation }));
  });
  return socket;
}
