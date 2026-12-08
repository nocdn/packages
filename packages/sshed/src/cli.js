import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { parseArgs, styleText } from "node:util";

import { generatePeerId } from "./crypto.js";
import { DEFAULT_DISCOVERY_PORT, startDiscovery } from "./discovery.js";
import { performHandshake } from "./protocol.js";
import {
  assertConfigPathWritable,
  findSshClientBinary,
  findSshKeygenBinary,
  findSshdBinary,
  generateEd25519KeyPair,
  startEphemeralSshd,
  startSleepPrevention,
  writeClientSshConfig,
} from "./sshd.js";
import {
  defaultConfigPath,
  formatDisplayPath,
  formatDuration,
  isValidHostAlias,
  isValidPublicKey,
  isValidUsername,
  parsePort,
  parseTimeoutMs,
  sanitizeHostAlias,
  shellQuoteArg,
} from "./utils.js";

const PING_INTERVAL_MS = 3_000;
const LIVENESS_TIMEOUT_MS = 10_000;
const FALLBACK_DIAL_DELAY_MS = 2_500;
const DIAL_RETRY_COOLDOWN_MS = 3_000;
const DIAL_TIMEOUT_MS = 4_000;

const options = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  code: { type: "string", short: "c" },
  yes: { type: "boolean", short: "y" },
  timeout: { type: "string", short: "t" },
  name: { type: "string", short: "n" },
  config: { type: "string" },
  port: { type: "string" },
  force: { type: "boolean" },
  "no-sleep-prevent": { type: "boolean" },
};

export async function readPackageInfo() {
  const url = new URL("../package.json", import.meta.url);
  return JSON.parse(await readFile(url, "utf8"));
}

function helpText(pkg, command) {
  return `${pkg.name} ${pkg.version}

${pkg.description}

Both devices run ${command} on the same local network (macOS or Linux), discover
each other automatically over LAN UDP, authenticate over an X25519 + AES-256-GCM
control channel, and start a temporary unprivileged OpenSSH server (sshd) using
ephemeral Ed25519 keys. No sudo, no ~/.ssh/config edits, and macOS Remote Login
does not need to be enabled.

Usage:
  ${command} [code] [options]

Options:
  -c, --code <code>        Shared secret code to pair automatically without prompts
  -y, --yes                Auto-accept the pairing confirmation on this side (prints the
                           6-digit verification code so an interactive peer running bare
                           "${command}" can confirm; works in non-TTY / AI agent shells)
  -t, --timeout <duration> Auto-close the session on BOTH devices after a duration
                           (seconds, or with a unit suffix: 30s, 10m, 1h)
  -n, --name <name>        Host alias to advertise to the peer (default: local hostname)
      --config <path>      Temporary SSH config path (default: ~/.cache/sshed/config)
      --port <port>        UDP discovery port, 1024-65535 (default: ${DEFAULT_DISCOVERY_PORT})
      --force              Overwrite an existing unmanaged file at --config
      --no-sleep-prevent   Do not run caffeinate on macOS while connected
  -h, --help               Show this help text
  -v, --version            Show the version

Pairing:
  Interactive (TTY):
    Run "${command}" with no code on both devices, then confirm the matching
    6-digit verification code shown on both screens.

  Agent / non-TTY pairing with an interactive peer:
    Have the user run bare "${command}" on the other Mac, and run
    "${command} --yes --timeout 15m" on this side. This side prints the 6-digit
    verification code and auto-accepts; the user confirms on the other Mac.

  Shared code (fully unattended on both sides):
    Run "${command} <secret-code>" (or "--code <secret-code>") with the same code
    on both devices. The code is never sent in plaintext on the network.

Using the connection:
  Once paired, ${command} writes a temporary SSH config (default ~/.cache/sshed/config)
  with StrictHostKeyChecking=yes, BatchMode=yes, ControlMaster=auto, and the
  remote host's alias plus the generic alias "peer":

    ssh -F ~/.cache/sshed/config peer "<command>"
    ssh -F ~/.cache/sshed/config <peer-name>
    scp -F ~/.cache/sshed/config ./file peer:/tmp/

  For AI agents / automation:
    1. Start "${command} --yes --timeout 15m" in the background (or use a shared code).
    2. Ask the user to run "${command}" on the other Mac and accept the prompt
       (share the printed 6-digit verification code if asked).
    3. Wait for ~/.cache/sshed/config to appear (or for "Connected to ..." on stdout).
    4. Run commands via: ssh -F ~/.cache/sshed/config peer "<command>"
    5. Stop ${command} (SIGINT/SIGTERM) when done, or let --timeout close both sides.

Teardown & lifecycle:
  Stopping or killing ${command} on EITHER device (Ctrl+C, SIGTERM, SIGHUP, SIGKILL,
  or --timeout expiring on either side) terminates ${command} on BOTH devices, stops
  both temporary sshd servers, closes any ControlMaster sockets, and removes all
  ephemeral keys and ~/.cache/sshed/config. If both devices pass --timeout, the
  shorter remaining duration applies to both.

Exit codes:
  0  Clean disconnect, timeout, or peer disconnect
  1  Runtime error or unexpected connection loss
  2  Usage error (invalid flags or missing --code without a TTY)
`;
}

function styleOut(format, text, stream) {
  try {
    return styleText(format, text, { stream });
  } catch {
    return text;
  }
}

async function defaultConfirmPair({
  peerName,
  peerAddress,
  verificationCode,
  stdin,
  stderr,
  signal,
}) {
  stderr.write(
    `\nFound ${styleOut("bold", peerName, stderr)} (${peerAddress})\n` +
      `Verification code: ${styleOut(["bold", "cyan"], verificationCode, stderr)}\n`,
  );

  const rl = createInterface({ input: stdin, output: stderr });
  const onAbort = () => {
    rl.close();
  };
  if (signal) {
    if (signal.aborted) {
      rl.close();
      return false;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const answer = await rl.question(
      `Confirm this code matches on ${peerName}. Accept? [y/N] `,
      { signal },
    );
    return /^y(?:es)?$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    rl.close();
  }
}

function listenTcpServer(bindAddress = "0.0.0.0") {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, bindAddress, () => {
      const address = server.address();
      resolve({
        server,
        port: typeof address === "object" && address ? address.port : 0,
      });
    });
  });
}

function connectTcp(host, port, timeoutMs = DIAL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("TCP connect timed out."));
    }, timeoutMs);
    timer.unref();

    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
  });
}

function computeEffectiveRemainingMs(localRemainingMs, peerRemainingMs) {
  const values = [];
  if (
    typeof localRemainingMs === "number" &&
    Number.isFinite(localRemainingMs) &&
    localRemainingMs >= 0
  ) {
    values.push(localRemainingMs);
  }
  if (
    typeof peerRemainingMs === "number" &&
    Number.isFinite(peerRemainingMs) &&
    peerRemainingMs >= 0
  ) {
    values.push(peerRemainingMs);
  }
  if (values.length === 0) {
    return null;
  }
  return Math.min(...values);
}

export async function runCli(
  argv,
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    platform = process.platform,
    homeDir = os.homedir(),
    hostname = os.hostname(),
    username = os.userInfo().username,
    packageInfo,
    confirmPair,
    signal,
    registerSignals = true,
    discoveryOptions = {},
    listenAddress,
    onConnected,
  } = {},
) {
  const pkg = packageInfo ?? (await readPackageInfo());
  const command = Object.keys(pkg.bin)[0];

  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options,
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    stderr.write(`Error: ${error.message}\nRun ${command} --help for usage.\n`);
    return 2;
  }

  if (values.help) {
    stdout.write(helpText(pkg, command));
    return 0;
  }
  if (values.version) {
    stdout.write(`${pkg.version}\n`);
    return 0;
  }

  if (positionals.length > 1) {
    stderr.write(
      `Error: expected at most one shared code argument.\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }
  if (positionals.length === 1 && values.code !== undefined) {
    stderr.write(
      `Error: provide the shared code either positionally or with --code, not both.\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }

  const code = values.code ?? positionals[0] ?? null;
  if (code !== null && code.trim() === "") {
    stderr.write(
      `Error: shared code must not be empty.\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }

  let timeoutMs = null;
  if (values.timeout !== undefined) {
    try {
      timeoutMs = parseTimeoutMs(values.timeout);
    } catch (error) {
      stderr.write(
        `Error: ${error.message}\nRun ${command} --help for usage.\n`,
      );
      return 2;
    }
  }

  let discoveryPort = DEFAULT_DISCOVERY_PORT;
  if (values.port !== undefined) {
    try {
      discoveryPort = parsePort(values.port, "port");
    } catch (error) {
      stderr.write(
        `Error: ${error.message}\nRun ${command} --help for usage.\n`,
      );
      return 2;
    }
  }

  let selfName;
  if (values.name !== undefined) {
    if (!isValidHostAlias(values.name)) {
      stderr.write(
        `Error: invalid --name "${values.name}". Use letters, numbers, dots, underscores, or hyphens.\nRun ${command} --help for usage.\n`,
      );
      return 2;
    }
    selfName = values.name;
  } else {
    selfName = sanitizeHostAlias(hostname);
  }

  const isInteractive = Boolean(stdin.isTTY && stdout.isTTY);
  if (!code && !values.yes && !confirmPair && !isInteractive) {
    stderr.write(
      `Error: pass --yes (to pair with an interactive peer) or --code <secret> when not running in an interactive terminal.\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }

  const configPath = values.config
    ? path.resolve(values.config)
    : defaultConfigPath(env, homeDir);

  if (!isValidUsername(username)) {
    stderr.write(`Error: unsupported local username "${username}".\n`);
    return 1;
  }

  let sshdPath;
  let sshKeygenPath;
  let sshClientPath;
  try {
    sshdPath = await findSshdBinary(platform);
    sshKeygenPath = await findSshKeygenBinary();
    sshClientPath = await findSshClientBinary();
    await assertConfigPathWritable(configPath, {
      force: Boolean(values.force),
    });
  } catch (error) {
    stderr.write(`Error: ${error.message}\n`);
    return 1;
  }

  const selfPeerId = generatePeerId();
  const abortController = new AbortController();
  const startedAt = Date.now();
  let deadlineAt = timeoutMs !== null ? startedAt + timeoutMs : null;

  let tcpServer = null;
  let discovery = null;
  let activeChannel = null;
  let sshdHandle = null;
  let configHandle = null;
  let sleepGuard = null;
  let runtimeDir = null;
  let timeoutTimer = null;
  let pingTimer = null;
  let livenessTimer = null;
  let cleanedUp = false;
  let finishSession = null;

  const clearTimers = () => {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (livenessTimer) {
      clearTimeout(livenessTimer);
      livenessTimer = null;
    }
  };

  const cleanup = async () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    clearTimers();

    if (discovery) {
      discovery.stop();
      discovery = null;
    }
    if (tcpServer) {
      try {
        tcpServer.close();
      } catch {
        // Already closed.
      }
      tcpServer = null;
    }
    if (activeChannel) {
      activeChannel.close();
      activeChannel = null;
    }
    if (sleepGuard) {
      sleepGuard.stop();
      sleepGuard = null;
    }
    if (configHandle) {
      await configHandle.cleanup();
      configHandle = null;
    }
    if (sshdHandle) {
      await sshdHandle.stop();
      sshdHandle = null;
    }
    if (runtimeDir) {
      try {
        await rm(runtimeDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
      runtimeDir = null;
    }
  };

  const onSignal = () => {
    abortController.abort();
    if (finishSession) {
      finishSession({ type: "local_signal" });
    }
  };

  if (registerSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);
  }
  if (signal) {
    if (signal.aborted) {
      onSignal();
    } else {
      signal.addEventListener("abort", onSignal, { once: true });
    }
  }

  const remainingMsNow = () =>
    deadlineAt !== null ? Math.max(0, deadlineAt - Date.now()) : null;

  try {
    const bound = await listenTcpServer(listenAddress ?? "0.0.0.0");
    tcpServer = bound.server;
    const controlPort = bound.port;

    const timeoutNote =
      timeoutMs !== null ? ` (timeout: ${formatDuration(timeoutMs)})` : "";
    const modeNote = code ? " with shared code" : "";
    stderr.write(
      `Waiting for a peer on the local network${modeNote}... ` +
        `[${selfName}]${timeoutNote}\n`,
    );

    const paired = await new Promise((resolve, reject) => {
      let settled = false;
      let handshakeInFlight = false;
      const seenPeers = new Map();
      const dialCooldown = new Map();

      const settle = (fn, value) => {
        if (settled) {
          return;
        }
        settled = true;
        abortController.signal.removeEventListener("abort", onAbort);
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        fn(value);
      };

      const onAbort = () => {
        settle(resolve, { outcome: "aborted" });
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });

      if (deadlineAt !== null) {
        timeoutTimer = setTimeout(() => {
          settle(resolve, { outcome: "timeout_waiting" });
          abortController.abort();
        }, remainingMsNow());
        timeoutTimer.unref();
      }

      const tryHandshake = async (socket, isInitiator) => {
        if (settled || handshakeInFlight) {
          socket.destroy();
          return;
        }
        handshakeInFlight = true;
        try {
          const autoConfirm = async ({
            peerName,
            peerAddress,
            verificationCode,
          }) => {
            stderr.write(
              `\nFound ${styleOut("bold", peerName, stderr)} (${peerAddress})\n` +
                `Verification code: ${styleOut(["bold", "cyan"], verificationCode, stderr)}\n` +
                `Auto-accepted (--yes); waiting for ${peerName} to confirm...\n`,
            );
            return true;
          };

          const result = await performHandshake({
            socket,
            isInitiator,
            selfPeerId,
            selfName,
            code,
            signal: abortController.signal,
            confirmPair:
              confirmPair ??
              (values.yes
                ? autoConfirm
                : (info) => defaultConfirmPair({ ...info, stdin, stderr })),
            onWaitingForPeer: (name) => {
              if (!values.yes) {
                stderr.write(`Waiting for ${name} to confirm...\n`);
              }
            },
          });
          settle(resolve, { outcome: "paired", ...result });
        } catch (error) {
          if (settled || abortController.signal.aborted) {
            return;
          }
          if (
            /declined/i.test(error.message) ||
            /shared code/i.test(error.message)
          ) {
            settle(reject, error);
            return;
          }
          // Transient peer error; resume listening for peers.
          handshakeInFlight = false;
        }
      };

      tcpServer.on("connection", (socket) => {
        void tryHandshake(socket, false);
      });

      const dialPeer = async (peer) => {
        if (settled || handshakeInFlight) {
          return;
        }
        const now = Date.now();
        const lastDial = dialCooldown.get(peer.peerId) ?? 0;
        if (now - lastDial < DIAL_RETRY_COOLDOWN_MS) {
          return;
        }
        dialCooldown.set(peer.peerId, now);
        try {
          const socket = await connectTcp(peer.address, peer.controlPort);
          if (settled || handshakeInFlight) {
            socket.destroy();
            return;
          }
          void tryHandshake(socket, true);
        } catch {
          // Will retry on subsequent beacon if still waiting.
        }
      };

      startDiscovery({
        peerId: selfPeerId,
        name: selfName,
        controlPort,
        code,
        discoveryPort,
        ...discoveryOptions,
        onPeer: (peer) => {
          if (settled || handshakeInFlight) {
            return;
          }
          const now = Date.now();
          if (!seenPeers.has(peer.peerId)) {
            seenPeers.set(peer.peerId, now);
          }
          const shouldInitiate = selfPeerId < peer.peerId;
          const waitedLongEnough =
            now - seenPeers.get(peer.peerId) >= FALLBACK_DIAL_DELAY_MS;
          if (shouldInitiate || waitedLongEnough) {
            void dialPeer(peer);
          }
        },
      })
        .then((handle) => {
          if (settled) {
            handle.stop();
          } else {
            discovery = handle;
          }
        })
        .catch((error) => {
          settle(reject, error);
        });
    });

    if (discovery) {
      discovery.stop();
      discovery = null;
    }
    if (tcpServer) {
      tcpServer.close();
      tcpServer = null;
    }

    if (paired.outcome === "aborted") {
      stderr.write("Cancelled.\n");
      return 0;
    }
    if (paired.outcome === "timeout_waiting") {
      stderr.write("Timed out waiting for a peer.\n");
      return 0;
    }

    activeChannel = paired.channel;
    const peerName = paired.peerName;
    const peerAddress = paired.peerAddress;

    runtimeDir = await mkdtemp(path.join(os.tmpdir(), "sshed-"));
    const hostKey = await generateEd25519KeyPair(
      runtimeDir,
      "host_key",
      sshKeygenPath,
    );
    const clientKey = await generateEd25519KeyPair(
      runtimeDir,
      "client_key",
      sshKeygenPath,
    );

    // Exchange ephemeral client public keys before starting sshd.
    await activeChannel.send({
      type: "ssh_key",
      clientPublicKey: clientKey.publicKey,
      username,
      name: selfName,
      remainingMs: remainingMsNow(),
    });

    const peerKeyMsg = await activeChannel.nextMessage({
      timeoutMs: 15_000,
      signal: abortController.signal,
    });
    if (peerKeyMsg.type === "shutdown") {
      stderr.write(`Disconnected by ${peerName}.\n`);
      return 0;
    }
    if (
      peerKeyMsg.type !== "ssh_key" ||
      !isValidPublicKey(peerKeyMsg.clientPublicKey) ||
      !isValidUsername(peerKeyMsg.username)
    ) {
      throw new Error("Peer sent invalid SSH key exchange data.");
    }

    const authorizedKeysPath = path.join(runtimeDir, "authorized_keys");
    await writeFile(
      authorizedKeysPath,
      `${peerKeyMsg.clientPublicKey.trim()}\n`,
      { mode: 0o600 },
    );

    let sshdUnexpectedExit = null;
    sshdHandle = await startEphemeralSshd({
      sshdPath,
      runtimeDir,
      hostKeyPath: hostKey.privateKeyPath,
      authorizedKeysPath,
      username,
      envPath: env.PATH,
      listenAddress,
      onUnexpectedExit: (info) => {
        sshdUnexpectedExit = info;
        if (finishSession) {
          finishSession({ type: "sshd_exit", info });
        }
      },
    });

    await activeChannel.send({
      type: "ssh_ready",
      sshPort: sshdHandle.port,
      hostPublicKey: hostKey.publicKey,
      username,
      name: selfName,
      remainingMs: remainingMsNow(),
    });

    const peerReadyMsg = await activeChannel.nextMessage({
      timeoutMs: 15_000,
      signal: abortController.signal,
    });
    if (peerReadyMsg.type === "shutdown") {
      stderr.write(`Disconnected by ${peerName}.\n`);
      return 0;
    }
    if (
      peerReadyMsg.type !== "ssh_ready" ||
      !Number.isInteger(peerReadyMsg.sshPort) ||
      peerReadyMsg.sshPort < 1 ||
      peerReadyMsg.sshPort > 65535 ||
      !isValidPublicKey(peerReadyMsg.hostPublicKey) ||
      !isValidUsername(peerReadyMsg.username)
    ) {
      throw new Error("Peer sent invalid SSH server details.");
    }

    const effectiveRemainingMs = computeEffectiveRemainingMs(
      remainingMsNow(),
      peerReadyMsg.remainingMs,
    );
    if (effectiveRemainingMs !== null) {
      deadlineAt = Date.now() + effectiveRemainingMs;
    }

    if (effectiveRemainingMs === 0) {
      await activeChannel.send({ type: "shutdown", reason: "timeout" });
      stderr.write("Session timed out — closed on both devices.\n");
      return 0;
    }

    const sessionId = `${selfPeerId.slice(0, 8)}-${paired.peerId.slice(0, 8)}`;
    configHandle = await writeClientSshConfig({
      configPath,
      runtimeDir,
      peerAlias: peerName,
      peerAddress,
      peerPort: peerReadyMsg.sshPort,
      peerUsername: peerReadyMsg.username,
      clientPrivateKeyPath: clientKey.privateKeyPath,
      peerHostPublicKey: peerReadyMsg.hostPublicKey,
      sessionId,
      force: Boolean(values.force),
      sshClientPath,
    });

    if (!values["no-sleep-prevent"]) {
      sleepGuard = startSleepPrevention(platform);
    }

    const displayConfig = formatDisplayPath(configPath, homeDir);
    const quotedConfig = shellQuoteArg(displayConfig);
    const expiryBanner =
      effectiveRemainingMs !== null
        ? ` [expires in ${formatDuration(effectiveRemainingMs)}]`
        : "";
    const aliasHint = peerName === "peer" ? "peer" : `${peerName} (or peer)`;

    stdout.write(
      `\n${styleOut(["bold", "green"], `Connected to ${peerName}`, stdout)} (${peerAddress})${expiryBanner}\n\n` +
        `  ssh -F ${quotedConfig} ${peerName} "<command>"\n` +
        `  ssh -F ${quotedConfig} ${peerName}\n` +
        `  scp -F ${quotedConfig} ./file ${peerName}:/tmp/\n\n` +
        `Alias:  ${aliasHint}\n` +
        `Config: ${displayConfig} (removed on exit)\n`,
    );
    stderr.write("Press Ctrl+C to disconnect both devices.\n");

    if (typeof onConnected === "function") {
      onConnected({
        peerName,
        peerAddress,
        peerPort: peerReadyMsg.sshPort,
        localPort: sshdHandle.port,
        configPath,
        effectiveRemainingMs,
      });
    }

    if (sshdUnexpectedExit) {
      await activeChannel.send({ type: "shutdown", reason: "error" });
      stderr.write("Error: temporary sshd exited unexpectedly.\n");
      return 1;
    }

    // Active session loop: keepalive + synced timeout + coordinated shutdown.
    const outcome = await new Promise((resolve) => {
      let done = false;
      const finish = (event) => {
        if (done) {
          return;
        }
        done = true;
        finishSession = null;
        clearTimers();
        resolve(event);
      };
      finishSession = finish;

      const resetLiveness = () => {
        if (livenessTimer) {
          clearTimeout(livenessTimer);
        }
        livenessTimer = setTimeout(() => {
          finish({ type: "liveness_lost" });
        }, LIVENESS_TIMEOUT_MS);
        livenessTimer.unref();
      };

      resetLiveness();

      pingTimer = setInterval(() => {
        void activeChannel?.send({ type: "ping" });
      }, PING_INTERVAL_MS);
      pingTimer.unref();

      if (deadlineAt !== null) {
        const waitMs = Math.max(0, deadlineAt - Date.now());
        timeoutTimer = setTimeout(() => {
          finish({ type: "local_timeout" });
        }, waitMs);
        timeoutTimer.unref();
      }

      activeChannel.drainMessages((msg) => {
        resetLiveness();
        if (msg.type === "ping") {
          void activeChannel?.send({ type: "pong" });
        } else if (msg.type === "shutdown") {
          finish({ type: "peer_shutdown", reason: msg.reason });
        }
      });

      activeChannel.once("close", () => {
        finish({ type: "peer_closed" });
      });

      if (abortController.signal.aborted) {
        finish({ type: "local_signal" });
      }
    });

    if (outcome.type === "local_timeout") {
      await activeChannel.send({ type: "shutdown", reason: "timeout" });
      stderr.write("Session timed out — closed on both devices.\n");
      return 0;
    }
    if (outcome.type === "local_signal") {
      await activeChannel.send({ type: "shutdown", reason: "user" });
      stderr.write("Disconnected.\n");
      return 0;
    }
    if (outcome.type === "peer_shutdown") {
      if (outcome.reason === "timeout") {
        stderr.write(`Session timed out (closed by ${peerName}).\n`);
        return 0;
      }
      if (outcome.reason === "error") {
        stderr.write(`Disconnected: ${peerName} encountered an error.\n`);
        return 1;
      }
      stderr.write(`Disconnected by ${peerName}.\n`);
      return 0;
    }
    if (outcome.type === "sshd_exit") {
      await activeChannel.send({ type: "shutdown", reason: "error" });
      stderr.write("Error: temporary sshd exited unexpectedly.\n");
      return 1;
    }

    stderr.write(`Lost connection to ${peerName}.\n`);
    return 1;
  } catch (error) {
    if (abortController.signal.aborted) {
      stderr.write("Cancelled.\n");
      return 0;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/declined/i.test(message)) {
      stderr.write(`${message}\n`);
      return 0;
    }
    stderr.write(`Error: ${message}\n`);
    return 1;
  } finally {
    if (registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSignal);
    }
    if (signal) {
      signal.removeEventListener("abort", onSignal);
    }
    await cleanup();
  }
}
