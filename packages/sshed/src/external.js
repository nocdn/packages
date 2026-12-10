import { spawn } from "node:child_process";
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { Resolver } from "node:dns/promises";
import { access, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { allocateEphemeralPort } from "./sshd.js";

export const QUICK_TUNNEL_DOMAIN = "trycloudflare.com";

const CLOUDFLARED_CANDIDATES = [
  "/opt/homebrew/bin/cloudflared",
  "/usr/local/bin/cloudflared",
  "/usr/bin/cloudflared",
];
const QUICK_TUNNEL_URL_RE =
  /https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.trycloudflare\.com)(?=[\s/"|]|$)/i;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PUBLIC_DNS_SERVERS = ["1.1.1.1", "1.0.0.1", "8.8.8.8"];

// Every SSH stream through the tunnel starts with this preface, so nothing
// reaches sshd unless it carries the token sent over the encrypted channel.
const STREAM_MAGIC = Buffer.from("sshed-s1", "ascii");
const STREAM_TOKEN_BYTES = 32;
const STREAM_ID_BYTES = 16;
const STREAM_PREFACE_BYTES =
  STREAM_MAGIC.length + STREAM_TOKEN_BYTES + STREAM_ID_BYTES;
const FORWARD_STREAM_ID = Buffer.alloc(STREAM_ID_BYTES);
const STREAM_PREFACE_TIMEOUT_MS = 10_000;
const REVERSE_STREAM_TIMEOUT_MS = 20_000;

export function generateJoinCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function generateStreamToken() {
  return randomBytes(STREAM_TOKEN_BYTES).toString("hex");
}

export function isValidStreamToken(value) {
  return (
    typeof value === "string" &&
    value.length === STREAM_TOKEN_BYTES * 2 &&
    /^[0-9a-f]+$/.test(value)
  );
}

/**
 * Accepts what people paste: a full https:// URL, a bare hostname, or just
 * the quick tunnel's words ("calm-river-blue-sky" -> *.trycloudflare.com).
 */
export function normalizeJoinTarget(input) {
  if (typeof input !== "string") {
    throw new Error("Missing tunnel address.");
  }
  let value = input.trim().toLowerCase();
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  value = value.replace(/[/?#].*$/, "");
  value = value.replace(/\.$/, "");
  if (value === "") {
    throw new Error("Missing tunnel address.");
  }
  if (!value.includes(".")) {
    value = `${value}.${QUICK_TUNNEL_DOMAIN}`;
  }
  const labels = value.split(".");
  if (
    value.length > 253 ||
    labels.length < 2 ||
    !labels.every((label) => HOST_LABEL_RE.test(label))
  ) {
    throw new Error(
      `Invalid tunnel address "${input.trim()}". Paste the address printed by sshed --external.`,
    );
  }
  return value;
}

export function parseQuickTunnelHostname(line) {
  const match = QUICK_TUNNEL_URL_RE.exec(String(line));
  return match ? match[1].toLowerCase() : null;
}

export async function findCloudflaredBinary(env = process.env) {
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = [
    ...pathDirs.map((dir) => path.join(dir, "cloudflared")),
    ...CLOUDFLARED_CANDIDATES,
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try the next location.
    }
  }
  throw new Error(
    "--external and --join need cloudflared on both devices. Install it with: brew install cloudflared",
  );
}

function cloudflaredEnv(env) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    // TUNNEL_* variables would silently change which tunnel or origin we use.
    if (key.startsWith("TUNNEL_")) {
      delete childEnv[key];
    }
  }
  return childEnv;
}

function spawnCloudflared({
  cloudflaredPath,
  args,
  env,
  onLine,
  onExit,
  onSpawn,
}) {
  const child = spawn(cloudflaredPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: cloudflaredEnv(env),
  });
  if (child.pid && typeof onSpawn === "function") {
    onSpawn(child.pid);
  }
  const recentLines = [];
  let stopping = false;
  let exited = false;

  const handleChunk = (() => {
    const pending = { stdout: "", stderr: "" };
    return (streamName) => (chunk) => {
      pending[streamName] += chunk;
      const lines = pending[streamName].split("\n");
      pending[streamName] = lines.pop();
      for (const raw of lines) {
        const line = raw.trimEnd();
        if (!line) {
          continue;
        }
        recentLines.push(line);
        if (recentLines.length > 20) {
          recentLines.shift();
        }
        onLine(line);
      }
    };
  })();

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", handleChunk("stdout"));
  child.stderr.on("data", handleChunk("stderr"));

  const exitPromise = new Promise((resolve) => {
    child.once("error", (error) => {
      exited = true;
      resolve({ error });
    });
    child.once("exit", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  let started = false;
  void exitPromise.then((info) => {
    // Startup failures are reported by the caller with cloudflared's error.
    if (started && !stopping && typeof onExit === "function") {
      onExit(info);
    }
  });

  return {
    child,
    exitPromise,
    recentLines,
    markStarted() {
      started = true;
    },
    lastError() {
      const errLine = [...recentLines].reverse().find((l) => /\bERR\b/.test(l));
      return errLine ? errLine.replace(/^\S+\s+ERR\s+/, "") : null;
    },
    async stop() {
      if (stopping) {
        return;
      }
      stopping = true;
      if (exited) {
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, 2_000);
      timer.unref();
      await exitPromise;
      clearTimeout(timer);
    },
  };
}

async function waitUntilReady(handle, ready, { timeoutMs, signal }) {
  let timer;
  let onAbort;
  const outcome = await Promise.race([
    ready.then(() => "ready"),
    handle.exitPromise.then(() => "exited"),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref();
    }),
    new Promise((resolve) => {
      if (!signal) {
        return;
      }
      onAbort = () => resolve("aborted");
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }),
  ]);
  clearTimeout(timer);
  if (onAbort) {
    signal.removeEventListener("abort", onAbort);
  }
  if (outcome !== "ready") {
    await handle.stop();
  }
  if (outcome === "aborted") {
    throw new Error("Operation aborted.");
  }
  if (outcome === "ready") {
    handle.markStarted();
  }
  return outcome;
}

/**
 * Opens an account-free Cloudflare quick tunnel that forwards raw TCP to
 * 127.0.0.1:<localPort>. Resolves once cloudflared has a public hostname and
 * a registered edge connection.
 */
export async function startQuickTunnel({
  cloudflaredPath,
  localPort,
  runtimeDir,
  env = process.env,
  timeoutMs = 60_000,
  signal,
  onSpawn,
  onExit,
}) {
  // An explicit empty config keeps ~/.cloudflared/config.yml (named tunnels,
  // ingress rules) from changing what this quick tunnel serves.
  const configPath = path.join(runtimeDir, "cloudflared.yml");
  await writeFile(configPath, "{}\n", { mode: 0o600 });

  let hostname = null;
  let registered = false;
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const handle = spawnCloudflared({
    cloudflaredPath,
    env,
    args: [
      "tunnel",
      "--no-autoupdate",
      // Quick tunnels default to QUIC only; auto falls back to HTTP/2 when
      // UDP is blocked.
      "--protocol",
      "auto",
      "--config",
      configPath,
      "--url",
      `tcp://127.0.0.1:${localPort}`,
    ],
    onLine(line) {
      hostname ??= parseQuickTunnelHostname(line);
      if (/Registered tunnel connection/i.test(line)) {
        registered = true;
      }
      if (hostname && registered) {
        resolveReady();
      }
    },
    onExit,
    onSpawn,
  });

  const outcome = await waitUntilReady(handle, ready, { timeoutMs, signal });
  if (outcome !== "ready") {
    const detail = handle.lastError();
    throw new Error(
      outcome === "timeout"
        ? `Cloudflare did not open a quick tunnel within ${Math.round(timeoutMs / 1000)}s.${detail ? ` Last error: ${detail}` : ""}`
        : `cloudflared exited before the tunnel was ready.${detail ? ` Last error: ${detail}` : ""}`,
    );
  }

  return {
    hostname,
    pid: handle.child.pid,
    stop: () => handle.stop(),
  };
}

/**
 * A brand new quick tunnel hostname takes a while (often ~30s) to appear in
 * DNS. Waiting here means the printed join line works the first time, and the
 * joiner's resolver never caches a "no such host" answer. Only public
 * resolvers are asked, so this machine's own DNS cache stays clean too.
 */
export async function waitForPublicDns(
  hostname,
  { timeoutMs = 90_000, intervalMs = 1_000, signal } = {},
) {
  const resolver = new Resolver({ timeout: 2_000, tries: 1 });
  resolver.setServers(PUBLIC_DNS_SERVERS);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      return false;
    }
    try {
      const addresses = await resolver.resolve4(hostname);
      if (addresses.length > 0) {
        return true;
      }
    } catch {
      // Not published yet; keep polling.
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      timer.unref();
      signal?.addEventListener("abort", resolve, { once: true });
    });
  }
  return false;
}

/**
 * Runs `cloudflared access tcp`, which listens on a local port and carries
 * each connection to the tunnel hostname over a WebSocket.
 */
export async function startAccessForwarder({
  cloudflaredPath,
  hostname,
  env = process.env,
  timeoutMs = 15_000,
  signal,
  onSpawn,
  onExit,
}) {
  const port = await allocateEphemeralPort("127.0.0.1");
  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  const handle = spawnCloudflared({
    cloudflaredPath,
    env,
    args: [
      "access",
      "tcp",
      "--hostname",
      hostname,
      "--url",
      `127.0.0.1:${port}`,
    ],
    onLine(line) {
      if (/Start Websocket listener/i.test(line)) {
        resolveReady();
      }
    },
    onExit,
    onSpawn,
  });

  const outcome = await waitUntilReady(handle, ready, { timeoutMs, signal });
  if (outcome !== "ready") {
    const detail = handle.lastError();
    throw new Error(
      `Could not start cloudflared access for ${hostname}.${detail ? ` Last error: ${detail}` : ""}`,
    );
  }

  return {
    port,
    pid: handle.child.pid,
    lastError: () => handle.lastError(),
    stop: () => handle.stop(),
  };
}

export const defaultExternalTransport = {
  findCloudflared: findCloudflaredBinary,
  startTunnel: startQuickTunnel,
  waitForDns: waitForPublicDns,
  startAccess: startAccessForwarder,
};

export function encodeStreamPreface(tokenHex, idBuffer = FORWARD_STREAM_ID) {
  return Buffer.concat([STREAM_MAGIC, Buffer.from(tokenHex, "hex"), idBuffer]);
}

/** Reads the fixed-size preface, then leaves any extra bytes on the socket. */
export function readStreamPreface(
  socket,
  timeoutMs = STREAM_PREFACE_TIMEOUT_MS,
) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      finish(new Error("Stream preface timed out."));
    }, timeoutMs);
    timer.unref();

    const finish = (error, value) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    const onError = (error) => finish(error);
    const onClose = () => finish(new Error("Stream closed before preface."));
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < STREAM_PREFACE_BYTES) {
        return;
      }
      socket.pause();
      const rest = buffer.subarray(STREAM_PREFACE_BYTES);
      if (rest.length > 0) {
        socket.unshift(rest);
      }
      const magic = buffer.subarray(0, STREAM_MAGIC.length);
      const token = buffer.subarray(
        STREAM_MAGIC.length,
        STREAM_MAGIC.length + STREAM_TOKEN_BYTES,
      );
      const id = Buffer.from(
        buffer.subarray(
          STREAM_MAGIC.length + STREAM_TOKEN_BYTES,
          STREAM_PREFACE_BYTES,
        ),
      );
      finish(null, { magicOk: magic.equals(STREAM_MAGIC), token, id });
    };

    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

function connectLocal(port, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

function pipeSockets(a, b, track) {
  track.add(a);
  track.add(b);
  const destroyBoth = () => {
    a.destroy();
    b.destroy();
    track.delete(a);
    track.delete(b);
  };
  a.on("error", destroyBoth);
  b.on("error", destroyBoth);
  a.on("close", destroyBoth);
  b.on("close", destroyBoth);
  a.pipe(b);
  b.pipe(a);
  a.resume();
  b.resume();
}

function listenLocal() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve({ server, port: server.address().port });
    });
  });
}

function closeRelay(server, sockets, extra = () => {}) {
  try {
    server.close();
  } catch {
    // Already closed.
  }
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  extra();
}

/**
 * Tunnel host side of the SSH relay.
 * - Incoming tunnel streams with the forward id go to the local sshd.
 * - Incoming tunnel streams with any other id answer an open_stream request.
 * - A local listener lets this side ssh to the joiner: each connection asks
 *   the joiner (over the control channel) to open a stream back through the
 *   tunnel to its own sshd.
 */
export async function startHostRelay({
  controlServer,
  streamToken,
  sshdPort,
  requestReverseStream,
}) {
  const sockets = new Set();
  const pending = new Map();
  const expected = Buffer.from(streamToken, "hex");

  const onTunnelConnection = async (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let preface;
    try {
      preface = await readStreamPreface(socket);
    } catch {
      socket.destroy();
      return;
    }
    if (!preface.magicOk || !timingSafeEqual(preface.token, expected)) {
      socket.destroy();
      return;
    }
    if (preface.id.equals(FORWARD_STREAM_ID)) {
      try {
        const local = await connectLocal(sshdPort);
        pipeSockets(socket, local, sockets);
      } catch {
        socket.destroy();
      }
      return;
    }
    const waiter = pending.get(preface.id.toString("hex"));
    if (!waiter) {
      socket.destroy();
      return;
    }
    pending.delete(preface.id.toString("hex"));
    waiter(socket);
  };

  controlServer.removeAllListeners("connection");
  controlServer.on("connection", (socket) => {
    void onTunnelConnection(socket);
  });

  const { server, port } = await listenLocal();
  server.on("connection", (local) => {
    sockets.add(local);
    local.pause();
    const id = randomBytes(STREAM_ID_BYTES);
    const key = id.toString("hex");
    const timer = setTimeout(() => {
      pending.delete(key);
      local.destroy();
    }, REVERSE_STREAM_TIMEOUT_MS);
    timer.unref();
    pending.set(key, (remote) => {
      clearTimeout(timer);
      pipeSockets(local, remote, sockets);
    });
    local.once("close", () => {
      clearTimeout(timer);
      pending.delete(key);
      sockets.delete(local);
    });
    void requestReverseStream(key);
  });

  return {
    localPort: port,
    close() {
      closeRelay(server, sockets, () => pending.clear());
    },
  };
}

/**
 * Joining side of the SSH relay.
 * - A local listener carries this side's ssh connections through the tunnel
 *   to the host's sshd.
 * - openReverseStream(id) answers the host's open_stream request by dialing
 *   through the tunnel and splicing it to this side's own sshd.
 */
export async function startJoinRelay({ accessPort, streamToken, sshdPort }) {
  const sockets = new Set();

  const { server, port } = await listenLocal();
  server.on("connection", async (local) => {
    sockets.add(local);
    local.pause();
    try {
      const remote = await connectLocal(accessPort);
      remote.write(encodeStreamPreface(streamToken));
      pipeSockets(local, remote, sockets);
    } catch {
      local.destroy();
      sockets.delete(local);
    }
  });

  return {
    localPort: port,
    async openReverseStream(idHex) {
      if (
        typeof idHex !== "string" ||
        !/^[0-9a-f]+$/.test(idHex) ||
        idHex.length !== STREAM_ID_BYTES * 2
      ) {
        return;
      }
      const id = Buffer.from(idHex, "hex");
      if (id.equals(FORWARD_STREAM_ID)) {
        return;
      }
      let remote;
      let local;
      try {
        remote = await connectLocal(accessPort);
        sockets.add(remote);
        remote.write(encodeStreamPreface(streamToken, id));
        local = await connectLocal(sshdPort);
        pipeSockets(remote, local, sockets);
      } catch {
        remote?.destroy();
        local?.destroy();
      }
    },
    close() {
      closeRelay(server, sockets);
    },
  };
}
