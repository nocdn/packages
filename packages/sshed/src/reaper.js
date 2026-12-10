import { execFile } from "node:child_process";
import { readFile, rm, rmdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const state = {
  sshdPid: null,
  helperPids: [],
  runtimeDir: null,
  configPath: null,
  sessionId: null,
  sshClientPath: "ssh",
  parentExisted: true,
};

let disarmed = false;
let buffer = "";

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function stopPid(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || !isPidAlive(pid)) {
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }

  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

function isSafeRuntimeDir(dir) {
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

async function reap() {
  if (disarmed) {
    return;
  }

  // cloudflared first, so the tunnel closes before sshd goes away.
  for (const pid of state.helperPids) {
    await stopPid(pid);
  }

  if (state.sshdPid) {
    await stopPid(state.sshdPid);
  }

  if (state.configPath) {
    try {
      await execFileAsync(
        state.sshClientPath || "ssh",
        ["-F", state.configPath, "-O", "exit", "peer"],
        { timeout: 1_500 },
      );
    } catch {
      // No active ControlMaster socket or already exited.
    }

    try {
      const current = await readFile(state.configPath, "utf8");
      if (
        !state.sessionId ||
        current.includes(`(session: ${state.sessionId})`)
      ) {
        await unlink(state.configPath);
      }
    } catch {
      // Already removed or unreadable.
    }

    const parentDir = path.dirname(state.configPath);
    if (!state.parentExisted || path.basename(parentDir) === "sshed") {
      try {
        await rmdir(parentDir);
      } catch {
        // Directory not empty or already removed.
      }
    }
  }

  if (isSafeRuntimeDir(state.runtimeDir)) {
    try {
      await rm(state.runtimeDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") {
    return;
  }
  if (msg.type === "disarm") {
    disarmed = true;
    process.exit(0);
  }
  if (msg.type === "update") {
    if (msg.sshdPid !== undefined) state.sshdPid = msg.sshdPid;
    if (Array.isArray(msg.helperPids)) state.helperPids = msg.helperPids;
    if (msg.runtimeDir !== undefined) state.runtimeDir = msg.runtimeDir;
    if (msg.configPath !== undefined) state.configPath = msg.configPath;
    if (msg.sessionId !== undefined) state.sessionId = msg.sessionId;
    if (msg.sshClientPath !== undefined)
      state.sshClientPath = msg.sshClientPath;
    if (msg.parentExisted !== undefined)
      state.parentExisted = msg.parentExisted;
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newlineIdx = buffer.indexOf("\n");
  while (newlineIdx !== -1) {
    handleLine(buffer.slice(0, newlineIdx));
    buffer = buffer.slice(newlineIdx + 1);
    newlineIdx = buffer.indexOf("\n");
  }
});

let reaping = false;
const triggerReap = () => {
  if (reaping) {
    return;
  }
  reaping = true;
  if (buffer.trim()) {
    handleLine(buffer);
    buffer = "";
  }
  void reap().finally(() => {
    process.exit(0);
  });
};

process.stdin.once("end", triggerReap);
process.stdin.once("close", triggerReap);
process.stdin.resume();
