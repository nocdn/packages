import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { parseArgs, styleText } from "node:util";

import { generatePeerId } from "./crypto.js";
import { DEFAULT_DISCOVERY_PORT, startDiscovery } from "./discovery.js";
import { helpText, manText } from "./docs.js";
import {
  defaultExternalTransport,
  generateJoinCode,
  generateStreamToken,
  isValidStreamToken,
  normalizeJoinTarget,
  startHostRelay,
  startJoinRelay,
} from "./external.js";
import { performHandshake } from "./protocol.js";
import {
  assertConfigPathWritable,
  findSshClientBinary,
  findSshKeygenBinary,
  findSshdBinary,
  generateEd25519KeyPair,
  startEphemeralSshd,
  startSessionReaper,
  startSleepPrevention,
  stopSessionFromConfig,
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
const MAX_WRONG_CODES = 3;
const JOIN_RETRY_WINDOW_MS = 60_000;
const JOIN_RETRY_DELAY_MS = 2_000;
const TUNNEL_FLUSH_WAIT_MS = 1_500;
const TUNNEL_LABEL = "via Cloudflare Tunnel";

const options = {
  help: { type: "boolean", short: "h" },
  man: { type: "boolean" },
  version: { type: "boolean", short: "v" },
  stop: { type: "boolean" },
  external: { type: "boolean", short: "e" },
  join: { type: "string", short: "j" },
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

async function defaultPromptJoinCode({ stdin, stderr }) {
  const rl = createInterface({ input: stdin, output: stderr });
  try {
    return (await rl.question("Code shown on the other Mac: ")).trim();
  } finally {
    rl.close();
  }
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    timer.unref();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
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
    externalTransport = defaultExternalTransport,
    promptJoinCode = defaultPromptJoinCode,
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
  if (values.man) {
    stdout.write(manText(pkg, command));
    return 0;
  }
  if (values.version) {
    stdout.write(`${pkg.version}\n`);
    return 0;
  }

  if (values.stop) {
    if (
      positionals.length > 0 ||
      values.code !== undefined ||
      values.yes ||
      values.timeout !== undefined ||
      values.name !== undefined ||
      values.port !== undefined ||
      values.force ||
      values["no-sleep-prevent"] ||
      values.external ||
      values.join !== undefined
    ) {
      stderr.write(
        `Error: --stop can only be combined with --config.\nRun ${command} --help for usage.\n`,
      );
      return 2;
    }
    const targetConfig = values.config
      ? path.resolve(values.config)
      : defaultConfigPath(env, homeDir);
    const displayTarget = formatDisplayPath(targetConfig, homeDir);
    try {
      const sshClientPath = await findSshClientBinary();
      const result = await stopSessionFromConfig({
        configPath: targetConfig,
        sshClientPath,
      });
      if (result.status === "not_found") {
        stderr.write(`No active sshed session found (${displayTarget}).\n`);
      } else if (result.status === "stopped") {
        stderr.write(`Stopped sshed session (pid ${result.pid}).\n`);
      } else {
        stderr.write(`Cleaned up stale sshed session (${displayTarget}).\n`);
      }
      return 0;
    } catch (error) {
      stderr.write(`Error: ${error.message}\n`);
      return 1;
    }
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

  let code = values.code ?? positionals[0] ?? null;
  if (code !== null && code.trim() === "") {
    stderr.write(
      `Error: shared code must not be empty.\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }

  if (values.external && values.join !== undefined) {
    stderr.write(
      `Error: use either --external (open a tunnel here) or --join (connect to one), not both.\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }
  let joinHost = null;
  if (values.join !== undefined) {
    try {
      joinHost = normalizeJoinTarget(values.join);
    } catch (error) {
      stderr.write(
        `Error: ${error.message}\nRun ${command} --help for usage.\n`,
      );
      return 2;
    }
  }
  const mode = values.external ? "host" : joinHost ? "join" : "lan";
  if (mode !== "lan" && values.port !== undefined) {
    stderr.write(
      `Error: --port only applies to local network discovery, not --external or --join.\nRun ${command} --help for usage.\n`,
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
  if (
    mode === "lan" &&
    !code &&
    !values.yes &&
    !confirmPair &&
    !isInteractive
  ) {
    stderr.write(
      `Error: pass --yes (to pair with an interactive peer) or --code <secret> when not running in an interactive terminal.\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }
  if (mode === "join" && !code && !isInteractive) {
    stderr.write(
      `Error: --join needs the code printed by "${command} --external", e.g. ${command} --join ${joinHost} 123456\nRun ${command} --help for usage.\n`,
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
  let cloudflaredPath = null;
  try {
    sshdPath = await findSshdBinary(platform);
    sshKeygenPath = await findSshKeygenBinary();
    sshClientPath = await findSshClientBinary();
    if (mode !== "lan") {
      cloudflaredPath = await externalTransport.findCloudflared(env);
    }
    await assertConfigPathWritable(configPath, {
      force: Boolean(values.force),
    });
  } catch (error) {
    stderr.write(`Error: ${error.message}\n`);
    return 1;
  }

  if (mode === "host" && !code) {
    code = generateJoinCode();
  }
  if (mode === "join" && !code) {
    code = await promptJoinCode({ stdin, stderr });
    if (!code) {
      stderr.write("Error: no code entered.\n");
      return 2;
    }
  }
  if (mode !== "lan") {
    code = code.trim();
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
  let reaper = null;
  let runtimeDir = null;
  let timeoutTimer = null;
  let pingTimer = null;
  let livenessTimer = null;
  let cleanedUp = false;
  let finishSession = null;
  let tunnelHandle = null;
  let accessHandle = null;
  let relay = null;
  let failPairing = null;
  const helperPids = [];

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
    if (relay) {
      relay.close();
      relay = null;
    }
    if (tunnelHandle) {
      await tunnelHandle.stop();
      tunnelHandle = null;
    }
    if (accessHandle) {
      await accessHandle.stop();
      accessHandle = null;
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
    if (reaper) {
      reaper.disarm();
      reaper = null;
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

  const versionLabel = styleOut("dim", `${command} v${pkg.version}`, stderr);
  const timeoutNote =
    timeoutMs !== null ? ` (timeout: ${formatDuration(timeoutMs)})` : "";

  const prepareRuntime = async () => {
    reaper ??= startSessionReaper();
    runtimeDir ??= await mkdtemp(path.join(os.tmpdir(), "sshed-"));
    reaper.update({ runtimeDir, sshClientPath });
  };

  const trackHelperPid = (pid) => {
    helperPids.push(pid);
    reaper?.update({ helperPids });
  };

  const onHelperExit = (what) => () => {
    if (finishSession) {
      finishSession({ type: "tunnel_closed", what });
    } else if (failPairing) {
      failPairing(new Error(`${what} exited unexpectedly.`));
    }
  };

  // Tunnel pairing honours Ctrl+C and --timeout the same way LAN discovery does.
  const waitForPairing = (work) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn, value) => {
        if (settled) {
          return;
        }
        settled = true;
        failPairing = null;
        abortController.signal.removeEventListener("abort", onAbort);
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        fn(value);
      };
      const onAbort = () => settle(resolve, { outcome: "aborted" });
      failPairing = (error) => settle(reject, error);
      if (abortController.signal.aborted) {
        onAbort();
        return;
      }
      abortController.signal.addEventListener("abort", onAbort, { once: true });
      if (deadlineAt !== null) {
        timeoutTimer = setTimeout(() => {
          settle(resolve, { outcome: "timeout_waiting" });
          abortController.abort();
        }, remainingMsNow());
        timeoutTimer.unref();
      }
      work().then(
        (value) => settle(resolve, value),
        (error) => settle(reject, error),
      );
    });

  const pairAsTunnelHost = async () => {
    const bound = await listenTcpServer("127.0.0.1");
    tcpServer = bound.server;
    stderr.write(
      `${versionLabel}: Opening a Cloudflare tunnel... [${selfName}]${timeoutNote}\n`,
    );
    await prepareRuntime();
    tunnelHandle = await externalTransport.startTunnel({
      cloudflaredPath,
      localPort: bound.port,
      runtimeDir,
      env,
      signal: abortController.signal,
      onSpawn: trackHelperPid,
      onExit: onHelperExit("The Cloudflare tunnel"),
    });
    if (cleanedUp || abortController.signal.aborted) {
      await tunnelHandle.stop();
      return { outcome: "aborted" };
    }

    stderr.write(
      `Tunnel address: ${tunnelHandle.hostname}\n` +
        "Waiting for the address to go live (new addresses take about 30 seconds)...\n",
    );
    const live = await externalTransport.waitForDns(tunnelHandle.hostname, {
      signal: abortController.signal,
    });
    if (abortController.signal.aborted) {
      return { outcome: "aborted" };
    }
    if (!live) {
      stderr.write(
        "Warning: the address is not in public DNS yet, so joining may need a few retries.\n",
      );
    }
    stdout.write(
      `\n${styleOut(["bold", "green"], "Tunnel ready.", stdout)} On the other Mac run:\n` +
        `  npx ${pkg.name}@latest --join ${tunnelHandle.hostname} ${shellQuoteArg(code)}\n\n`,
    );
    stderr.write("Waiting for the other Mac to join...\n");

    return new Promise((resolve, reject) => {
      let inFlight = false;
      let done = false;
      let wrongCodes = 0;
      tcpServer.on("connection", async (socket) => {
        if (done || inFlight) {
          socket.destroy();
          return;
        }
        inFlight = true;
        try {
          const result = await performHandshake({
            socket,
            isInitiator: false,
            selfPeerId,
            selfName,
            code,
            signal: abortController.signal,
          });
          done = true;
          resolve({ outcome: "paired", ...result });
        } catch (error) {
          inFlight = false;
          if (done || abortController.signal.aborted) {
            return;
          }
          // Only a wrong code counts; dropped or garbled connections do not.
          if (!/shared code/i.test(error.message)) {
            return;
          }
          wrongCodes += 1;
          if (wrongCodes >= MAX_WRONG_CODES) {
            done = true;
            reject(
              new Error(
                `${MAX_WRONG_CODES} wrong codes. Closed the tunnel so nobody else can try.`,
              ),
            );
            return;
          }
          stderr.write(
            `Someone tried to join with the wrong code (${wrongCodes} of ${MAX_WRONG_CODES} attempts).\n`,
          );
        }
      });
    });
  };

  const pairAsJoiner = async () => {
    stderr.write(
      `${versionLabel}: Joining ${joinHost}... [${selfName}]${timeoutNote}\n`,
    );
    await prepareRuntime();
    accessHandle = await externalTransport.startAccess({
      cloudflaredPath,
      hostname: joinHost,
      env,
      signal: abortController.signal,
      onSpawn: trackHelperPid,
      onExit: onHelperExit("cloudflared"),
    });
    if (cleanedUp || abortController.signal.aborted) {
      await accessHandle.stop();
      return { outcome: "aborted" };
    }

    const giveUpAt = Date.now() + JOIN_RETRY_WINDOW_MS;
    let warned = false;
    for (;;) {
      try {
        const socket = await connectTcp("127.0.0.1", accessHandle.port);
        const result = await performHandshake({
          socket,
          isInitiator: true,
          selfPeerId,
          selfName,
          code,
          signal: abortController.signal,
        });
        return { outcome: "paired", ...result };
      } catch (error) {
        if (abortController.signal.aborted) {
          return { outcome: "aborted" };
        }
        if (/rejected the shared code/i.test(error.message)) {
          throw new Error(
            `Wrong code. Use the code printed by "${command} --external" on the other Mac.`,
            { cause: error },
          );
        }
        if (/shared code/i.test(error.message)) {
          throw error;
        }
        if (Date.now() >= giveUpAt) {
          const detail = accessHandle.lastError?.();
          throw new Error(
            `Could not reach ${joinHost}. Check the address, and that "${command} --external" is still running on the other Mac.` +
              (detail ? ` Last cloudflared error: ${detail}` : ""),
            { cause: error },
          );
        }
        if (!warned) {
          warned = true;
          stderr.write(
            `Can't reach ${joinHost} yet. Retrying for up to a minute...\n`,
          );
        }
        await delay(JOIN_RETRY_DELAY_MS, abortController.signal);
      }
    }
  };

  // In tunnel modes, wait briefly after a shutdown frame so cloudflared can
  // deliver it before it is stopped.
  const sendShutdown = async (reason) => {
    const channel = activeChannel;
    if (!channel) {
      return;
    }
    await channel.send({ type: "shutdown", reason });
    if (mode !== "lan" && !channel.closed) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, TUNNEL_FLUSH_WAIT_MS);
        timer.unref();
        channel.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  try {
    let paired;
    if (mode !== "lan") {
      paired = await waitForPairing(
        mode === "host" ? pairAsTunnelHost : pairAsJoiner,
      );
    } else {
      const bound = await listenTcpServer(listenAddress ?? "0.0.0.0");
      tcpServer = bound.server;
      const controlPort = bound.port;

      const modeNote = code ? " with shared code" : "";
      stderr.write(
        `${versionLabel}: Waiting for a peer on the local network${modeNote}... ` +
          `[${selfName}]${timeoutNote}\n`,
      );

      paired = await new Promise((resolve, reject) => {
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
        abortController.signal.addEventListener("abort", onAbort, {
          once: true,
        });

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
    const peerLabel = mode === "lan" ? peerAddress : TUNNEL_LABEL;

    await prepareRuntime();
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
      // Through a tunnel, sshd is only reached via the relay, never the LAN.
      listenAddress: mode === "lan" ? listenAddress : "127.0.0.1",
      onUnexpectedExit: (info) => {
        sshdUnexpectedExit = info;
        if (finishSession) {
          finishSession({ type: "sshd_exit", info });
        }
      },
    });
    reaper.update({ sshdPid: sshdHandle.process.pid });

    let streamToken = null;
    if (mode === "host") {
      streamToken = generateStreamToken();
      relay = await startHostRelay({
        controlServer: tcpServer,
        streamToken,
        sshdPort: sshdHandle.port,
        requestReverseStream: (id) =>
          activeChannel?.send({ type: "open_stream", id }),
      });
    }

    await activeChannel.send({
      type: "ssh_ready",
      sshPort: sshdHandle.port,
      hostPublicKey: hostKey.publicKey,
      username,
      name: selfName,
      remainingMs: remainingMsNow(),
      ...(streamToken ? { streamToken } : {}),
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
      !isValidUsername(peerReadyMsg.username) ||
      (mode === "join" && !isValidStreamToken(peerReadyMsg.streamToken))
    ) {
      throw new Error("Peer sent invalid SSH server details.");
    }

    if (mode === "join") {
      relay = await startJoinRelay({
        accessPort: accessHandle.port,
        streamToken: peerReadyMsg.streamToken,
        sshdPort: sshdHandle.port,
      });
    }

    const effectiveRemainingMs = computeEffectiveRemainingMs(
      remainingMsNow(),
      peerReadyMsg.remainingMs,
    );
    if (effectiveRemainingMs !== null) {
      deadlineAt = Date.now() + effectiveRemainingMs;
    }

    if (effectiveRemainingMs === 0) {
      await sendShutdown("timeout");
      stderr.write("Session timed out — closed on both devices.\n");
      return 0;
    }

    const sessionId = `${selfPeerId.slice(0, 8)}-${paired.peerId.slice(0, 8)}`;
    configHandle = await writeClientSshConfig({
      configPath,
      runtimeDir,
      peerAlias: peerName,
      peerAddress: mode === "lan" ? peerAddress : "127.0.0.1",
      peerPort: mode === "lan" ? peerReadyMsg.sshPort : relay.localPort,
      peerUsername: peerReadyMsg.username,
      clientPrivateKeyPath: clientKey.privateKeyPath,
      peerHostPublicKey: peerReadyMsg.hostPublicKey,
      sessionId,
      force: Boolean(values.force),
      sshClientPath,
    });
    reaper.update({
      configPath,
      sessionId,
      parentExisted: configHandle.parentExisted,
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
      `\n${styleOut(["bold", "green"], `Connected to ${peerName}`, stdout)} (${peerLabel})${expiryBanner}\n\n` +
        `  ssh -F ${quotedConfig} ${peerName} "<command>"\n` +
        `  ssh -F ${quotedConfig} ${peerName}\n` +
        `  scp -F ${quotedConfig} ./file ${peerName}:/tmp/\n\n` +
        `Alias:  ${aliasHint}\n` +
        `Config: ${displayConfig} (removed on exit)\n`,
    );
    stderr.write("Press Ctrl+C to disconnect both devices.\n");

    if (typeof onConnected === "function") {
      onConnected({
        mode,
        peerName,
        peerAddress,
        peerPort: peerReadyMsg.sshPort,
        localPort: sshdHandle.port,
        configPath,
        effectiveRemainingMs,
      });
    }

    if (sshdUnexpectedExit) {
      await sendShutdown("error");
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
        } else if (msg.type === "open_stream" && mode === "join") {
          void relay?.openReverseStream(msg.id);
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
      await sendShutdown("timeout");
      stderr.write("Session timed out — closed on both devices.\n");
      return 0;
    }
    if (outcome.type === "local_signal") {
      await sendShutdown("user");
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
      await sendShutdown("error");
      stderr.write("Error: temporary sshd exited unexpectedly.\n");
      return 1;
    }
    if (outcome.type === "tunnel_closed") {
      stderr.write(`Lost the tunnel: ${outcome.what} exited.\n`);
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
