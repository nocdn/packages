import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readFile,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  isValidHostAlias,
  isValidIpAddress,
  isValidPublicKey,
  isValidUsername,
  quoteSshValue,
} from "./utils.js";

const execFileAsync = promisify(execFile);

export const SSH_CONFIG_HEADER_PREFIX =
  "# Temporary SSH config managed by @nocdn/sshed";

const SSHD_CANDIDATES = [
  "/usr/sbin/sshd",
  "/usr/bin/sshd",
  "/sbin/sshd",
  "/opt/homebrew/sbin/sshd",
  "/usr/local/sbin/sshd",
];

const SSH_KEYGEN_CANDIDATES = [
  "/usr/bin/ssh-keygen",
  "/opt/homebrew/bin/ssh-keygen",
  "/usr/local/bin/ssh-keygen",
];

const SSH_CLIENT_CANDIDATES = [
  "/usr/bin/ssh",
  "/opt/homebrew/bin/ssh",
  "/usr/local/bin/ssh",
];

async function findExecutable(candidates) {
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export async function findSshdBinary(platform = process.platform) {
  if (platform === "win32") {
    throw new Error("sshed requires OpenSSH sshd on macOS or Linux.");
  }
  const found = await findExecutable(SSHD_CANDIDATES);
  if (found) {
    return found;
  }
  if (platform === "linux") {
    throw new Error(
      "Could not find sshd. Install openssh-server (for example: sudo apt install openssh-server) and try again.",
    );
  }
  throw new Error(
    "Could not find /usr/sbin/sshd. OpenSSH server is required to host a temporary SSH session.",
  );
}

export async function findSshKeygenBinary() {
  return (await findExecutable(SSH_KEYGEN_CANDIDATES)) ?? "ssh-keygen";
}

export async function findSshClientBinary() {
  return (await findExecutable(SSH_CLIENT_CANDIDATES)) ?? "ssh";
}

export async function generateEd25519KeyPair(
  runtimeDir,
  name,
  sshKeygenPath = "ssh-keygen",
) {
  const privateKeyPath = path.join(runtimeDir, name);
  const publicKeyPath = `${privateKeyPath}.pub`;
  try {
    await execFileAsync(
      sshKeygenPath,
      [
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-C",
        "sshed-ephemeral",
        "-f",
        privateKeyPath,
      ],
      { timeout: 10_000 },
    );
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(
        "Could not find ssh-keygen. Install OpenSSH client tools and try again.",
        { cause: error },
      );
    }
    throw new Error("Failed to generate ephemeral SSH keypair.", {
      cause: error,
    });
  }
  await chmod(privateKeyPath, 0o600);
  const publicKey = (await readFile(publicKeyPath, "utf8")).trim();
  if (!isValidPublicKey(publicKey)) {
    throw new Error("Generated SSH public key has an unexpected format.");
  }
  return { privateKeyPath, publicKeyPath, publicKey };
}

export function allocateEphemeralPort(host = "0.0.0.0") {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

export function buildSshdConfig({
  port,
  hostKeyPath,
  authorizedKeysPath,
  username,
  envPath,
  listenAddress,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid sshd port: ${port}`);
  }
  if (!isValidUsername(username)) {
    throw new Error(`Invalid username for sshd: ${username}`);
  }

  const lines = [];
  if (listenAddress) {
    if (!isValidIpAddress(listenAddress)) {
      throw new Error(`Invalid listen address: ${listenAddress}`);
    }
    lines.push(`ListenAddress ${listenAddress}`);
  }
  lines.push(
    `Port ${port}`,
    `HostKey ${quoteSshValue(hostKeyPath)}`,
    `AuthorizedKeysFile ${quoteSshValue(authorizedKeysPath)}`,
    "PidFile none",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "UsePAM no",
    "StrictModes no",
    "PrintMotd no",
    `AllowUsers ${username}`,
    "Subsystem sftp internal-sftp",
  );

  if (
    typeof envPath === "string" &&
    envPath.length > 0 &&
    !/[\r\n\0"]/.test(envPath)
  ) {
    lines.push(`SetEnv ${quoteSshValue(`PATH=${envPath}`)}`);
  }

  return `${lines.join("\n")}\n`;
}

function waitForChildExit(child, timeoutMs = 2000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      resolve();
    }, timeoutMs);
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function startEphemeralSshd({
  sshdPath,
  runtimeDir,
  hostKeyPath,
  authorizedKeysPath,
  username,
  envPath,
  listenAddress,
  onUnexpectedExit,
}) {
  const maxAttempts = 3;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const port = await allocateEphemeralPort(listenAddress ?? "0.0.0.0");
    const sshdConfigPath = path.join(runtimeDir, "sshd_config");
    const configText = buildSshdConfig({
      port,
      hostKeyPath,
      authorizedKeysPath,
      username,
      envPath,
      listenAddress,
    });
    await writeFile(sshdConfigPath, configText, { mode: 0o600 });

    try {
      const started = await spawnSshdAttempt({
        sshdPath,
        sshdConfigPath,
        port,
        onUnexpectedExit,
      });
      return started;
    } catch (error) {
      lastError = error;
      if (!/Address already in use/i.test(error.message)) {
        throw error;
      }
    }
  }

  throw lastError ?? new Error("Failed to start temporary sshd.");
}

function spawnSshdAttempt({
  sshdPath,
  sshdConfigPath,
  port,
  onUnexpectedExit,
}) {
  return new Promise((resolve, reject) => {
    const child = spawn(sshdPath, ["-D", "-e", "-f", sshdConfigPath], {
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderrLog = "";
    let ready = false;
    let stopping = false;

    const startupTimer = setTimeout(() => {
      if (!ready) {
        stopping = true;
        child.kill("SIGTERM");
        reject(
          new Error(
            `Timed out starting temporary sshd.${stderrLog ? ` Log: ${stderrLog.trim()}` : ""}`,
          ),
        );
      }
    }, 5_000);
    startupTimer.unref();

    const finishReady = () => {
      if (ready) {
        return;
      }
      ready = true;
      clearTimeout(startupTimer);
      resolve({
        port,
        process: child,
        async stop() {
          if (stopping) {
            return;
          }
          stopping = true;
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGTERM");
            } catch {
              // Already exited.
            }
            await waitForChildExit(child, 2_000);
          }
        },
      });
    };

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderrLog.length < 4096) {
        stderrLog += chunk;
      }
      if (!ready && /Server listening on /i.test(stderrLog)) {
        finishReady();
      }
    });

    child.once("error", (error) => {
      clearTimeout(startupTimer);
      if (!ready) {
        reject(new Error("Failed to launch sshd.", { cause: error }));
      }
    });

    child.once("exit", (code, signal) => {
      clearTimeout(startupTimer);
      if (!ready) {
        const detail = stderrLog.trim();
        reject(
          new Error(
            `Temporary sshd exited before listening (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`,
          ),
        );
        return;
      }
      if (!stopping && typeof onUnexpectedExit === "function") {
        onUnexpectedExit({ code, signal, log: stderrLog.trim() });
      }
    });
  });
}

export async function assertConfigPathWritable(
  configPath,
  { force = false } = {},
) {
  let existing;
  try {
    existing = await readFile(configPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw new Error(`Could not inspect SSH config path ${configPath}.`, {
      cause: error,
    });
  }

  if (!force && !existing.startsWith(SSH_CONFIG_HEADER_PREFIX)) {
    throw new Error(
      `Refusing to overwrite existing file at ${configPath} (not created by sshed). Pass --force or choose another --config path.`,
    );
  }
}

export function buildClientSshConfig({
  peerAlias,
  peerAddress,
  peerPort,
  peerUsername,
  clientPrivateKeyPath,
  knownHostsPath,
  controlPath,
  sessionId,
  pid = process.pid,
  runtimeDir,
}) {
  if (!isValidHostAlias(peerAlias)) {
    throw new Error(`Invalid peer host alias: ${peerAlias}`);
  }
  if (!isValidIpAddress(peerAddress)) {
    throw new Error(`Invalid peer IP address: ${peerAddress}`);
  }
  if (!Number.isInteger(peerPort) || peerPort < 1 || peerPort > 65535) {
    throw new Error(`Invalid peer SSH port: ${peerPort}`);
  }
  if (!isValidUsername(peerUsername)) {
    throw new Error(`Invalid peer username: ${peerUsername}`);
  }

  const hostLine =
    peerAlias === "peer" ? "Host peer" : `Host ${peerAlias} peer`;
  const headerLines = [`${SSH_CONFIG_HEADER_PREFIX} (session: ${sessionId})`];
  if (Number.isInteger(pid) && pid > 0) {
    headerLines.push(`# pid: ${pid}`);
  }
  if (
    typeof runtimeDir === "string" &&
    runtimeDir.length > 0 &&
    !/[\r\n\0]/.test(runtimeDir)
  ) {
    headerLines.push(`# runtime: ${runtimeDir}`);
  }
  headerLines.push("# Removed automatically when sshed exits.");

  return [
    ...headerLines,
    hostLine,
    `  HostName ${peerAddress}`,
    `  Port ${peerPort}`,
    `  User ${peerUsername}`,
    `  IdentityFile ${quoteSshValue(clientPrivateKeyPath)}`,
    "  IdentitiesOnly yes",
    `  UserKnownHostsFile ${quoteSshValue(knownHostsPath)}`,
    "  StrictHostKeyChecking yes",
    "  BatchMode yes",
    "  ControlMaster auto",
    `  ControlPath ${quoteSshValue(controlPath)}`,
    "  ControlPersist 60s",
    "  ServerAliveInterval 15",
    "  ServerAliveCountMax 3",
    "",
  ].join("\n");
}

export async function writeClientSshConfig({
  configPath,
  runtimeDir,
  peerAlias,
  peerAddress,
  peerPort,
  peerUsername,
  clientPrivateKeyPath,
  peerHostPublicKey,
  sessionId,
  force = false,
  sshClientPath = "ssh",
}) {
  if (!isValidPublicKey(peerHostPublicKey)) {
    throw new Error("Peer sent an invalid SSH host public key.");
  }

  await assertConfigPathWritable(configPath, { force });

  const knownHostsPath = path.join(runtimeDir, "known_hosts");
  const controlPath = path.join(runtimeDir, "cm");
  const knownHostLine = `[${peerAddress}]:${peerPort} ${peerHostPublicKey.trim()}\n`;
  await writeFile(knownHostsPath, knownHostLine, { mode: 0o600 });

  const parentDir = path.dirname(configPath);
  let parentExisted = true;
  try {
    await access(parentDir, fsConstants.F_OK);
  } catch {
    parentExisted = false;
  }

  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const content = buildClientSshConfig({
    peerAlias,
    peerAddress,
    peerPort,
    peerUsername,
    clientPrivateKeyPath,
    knownHostsPath,
    controlPath,
    sessionId,
    pid: process.pid,
    runtimeDir,
  });
  await writeFile(configPath, content, { mode: 0o600 });

  let cleaned = false;
  return {
    configPath,
    knownHostsPath,
    controlPath,
    parentExisted,
    async cleanup() {
      if (cleaned) {
        return;
      }
      cleaned = true;

      try {
        await execFileAsync(
          sshClientPath,
          ["-F", configPath, "-O", "exit", "peer"],
          { timeout: 1_500 },
        );
      } catch {
        // No active ControlMaster socket or already exited.
      }

      try {
        const current = await readFile(configPath, "utf8");
        if (current.includes(`(session: ${sessionId})`)) {
          await unlink(configPath);
        }
      } catch {
        // Already removed or unreadable.
      }

      if (!parentExisted || path.basename(parentDir) === "sshed") {
        try {
          await rmdir(parentDir);
        } catch {
          // Directory not empty or already removed.
        }
      }
    },
  };
}

export function startSleepPrevention(platform = process.platform) {
  if (platform !== "darwin") {
    return { stop() {} };
  }
  let child;
  try {
    child = spawn("caffeinate", ["-i", "-w", String(process.pid)], {
      stdio: "ignore",
    });
    child.on("error", () => {
      // Optional helper; ignore if unavailable.
    });
    child.unref();
  } catch {
    return { stop() {} };
  }

  return {
    stop() {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      } catch {
        // Ignore if already exited.
      }
    },
  };
}

export function startSessionReaper() {
  const reaperPath = fileURLToPath(new URL("./reaper.js", import.meta.url));
  let child;
  try {
    child = spawn(process.execPath, [reaperPath], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", () => {
      // Best-effort safety helper.
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE if reaper already exited.
    });
    child.unref();
  } catch {
    return { update() {}, disarm() {} };
  }

  let disarmed = false;
  return {
    update(patch) {
      if (disarmed || !child.stdin.writable) {
        return;
      }
      try {
        child.stdin.write(`${JSON.stringify({ type: "update", ...patch })}\n`);
      } catch {
        // Ignore write errors on closed pipe.
      }
    },
    disarm() {
      if (disarmed) {
        return;
      }
      disarmed = true;
      try {
        if (child.stdin.writable) {
          child.stdin.end(`${JSON.stringify({ type: "disarm" })}\n`);
        }
      } catch {
        // Ignore if already closed.
      }
    },
  };
}

export function parseManagedConfigMetadata(content) {
  if (
    typeof content !== "string" ||
    !content.startsWith(SSH_CONFIG_HEADER_PREFIX)
  ) {
    return null;
  }
  const sessionMatch = /\(session:\s*([^)\r\n]+)\)/.exec(content);
  const pidMatch = /^#\s*pid:\s*(\d+)\s*$/m.exec(content);
  const runtimeMatch = /^#\s*runtime:\s*(.+?)\s*$/m.exec(content);
  return {
    sessionId: sessionMatch ? sessionMatch[1].trim() : null,
    pid: pidMatch ? Number(pidMatch[1]) : null,
    runtimeDir: runtimeMatch ? runtimeMatch[1].trim() : null,
  };
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function isSafeTempRuntimeDir(dir) {
  if (typeof dir !== "string" || dir.length === 0) {
    return false;
  }
  const resolved = path.resolve(dir);
  const tmpRoot = path.resolve(os.tmpdir());
  return (
    path.dirname(resolved) === tmpRoot &&
    path.basename(resolved).startsWith("sshed-")
  );
}

export async function stopSessionFromConfig({
  configPath,
  sshClientPath = "ssh",
  waitMs = 4_000,
}) {
  let content;
  try {
    content = await readFile(configPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "not_found", pid: null };
    }
    throw new Error(`Could not read SSH config at ${configPath}.`, {
      cause: error,
    });
  }

  const meta = parseManagedConfigMetadata(content);
  if (!meta) {
    throw new Error(
      `Refusing to touch ${configPath} because it was not created by sshed.`,
    );
  }

  let signaledPid = null;
  if (
    Number.isInteger(meta.pid) &&
    meta.pid > 1 &&
    meta.pid !== process.pid &&
    isProcessAlive(meta.pid)
  ) {
    signaledPid = meta.pid;
    try {
      process.kill(meta.pid, "SIGTERM");
    } catch {
      // Process exited right before kill.
    }

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && isProcessAlive(meta.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const fileDeadline = Date.now() + 500;
    while (Date.now() < fileDeadline) {
      try {
        await access(configPath, fsConstants.F_OK);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        return { status: "stopped", pid: signaledPid };
      }
    }
  }

  try {
    await execFileAsync(
      sshClientPath,
      ["-F", configPath, "-O", "exit", "peer"],
      {
        timeout: 1_500,
      },
    );
  } catch {
    // No active ControlMaster socket.
  }

  try {
    const latest = await readFile(configPath, "utf8");
    if (latest.startsWith(SSH_CONFIG_HEADER_PREFIX)) {
      await unlink(configPath);
    }
  } catch {
    // Already removed.
  }

  const parentDir = path.dirname(configPath);
  if (path.basename(parentDir) === "sshed") {
    try {
      await rmdir(parentDir);
    } catch {
      // Directory not empty or already removed.
    }
  }

  if (isSafeTempRuntimeDir(meta.runtimeDir)) {
    try {
      await rm(meta.runtimeDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  return {
    status: signaledPid ? "stopped" : "cleaned_stale",
    pid: signaledPid ?? meta.pid,
  };
}
