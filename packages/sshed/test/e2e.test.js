import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import dgram from "node:dgram";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runCli } from "../src/cli.js";
import {
  findSshClientBinary,
  findSshdBinary,
  parseManagedConfigMetadata,
} from "../src/sshd.js";

const execFileAsync = promisify(execFile);

const packageInfo = {
  name: "@nocdn/sshed",
  version: "0.0.1",
  description:
    "Open a temporary peer-to-peer SSH connection between two devices on your local network.",
  bin: { sshed: "bin/cli.js" },
};

let hasSshd;
let sshClientPath = "ssh";
try {
  await findSshdBinary();
  sshClientPath = await findSshClientBinary();
  hasSshd = true;
} catch {
  hasSshd = false;
}

function allocateUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

async function fileExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

test(
  "two peers pair with shared code, run bidirectional SSH commands, and tear down together",
  { skip: !hasSshd },
  async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-e2e-"));
    const portA = await allocateUdpPort();
    const portB = await allocateUdpPort();
    const configA = path.join(tmp, "cache-a", "sshed", "config");
    const configB = path.join(tmp, "cache-b", "sshed", "config");
    const abortA = new AbortController();
    const abortB = new AbortController();

    let outA = "";
    let errA = "";
    let outB = "";
    let errB = "";

    let resolveConnA;
    let resolveConnB;
    const connA = new Promise((r) => (resolveConnA = r));
    const connB = new Promise((r) => (resolveConnB = r));

    try {
      const runA = runCli(
        [
          "--code",
          "e2e-pair-secret",
          "--name",
          "mac-a",
          "--config",
          configA,
          "--port",
          String(portA),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          signal: abortA.signal,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetPort: portB,
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 100,
          },
          stdout: { isTTY: false, write: (c) => (outA += c) },
          stderr: { isTTY: false, write: (c) => (errA += c) },
          onConnected: resolveConnA,
        },
      );

      const runB = runCli(
        [
          "--code",
          "e2e-pair-secret",
          "--name",
          "mac-b",
          "--config",
          configB,
          "--port",
          String(portB),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          signal: abortB.signal,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetPort: portA,
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 100,
          },
          stdout: { isTTY: false, write: (c) => (outB += c) },
          stderr: { isTTY: false, write: (c) => (errB += c) },
          onConnected: resolveConnB,
        },
      );

      const [infoA, infoB] = await Promise.all([connA, connB]);
      assert.equal(infoA.peerName, "mac-b");
      assert.equal(infoB.peerName, "mac-a");
      assert.equal(await fileExists(configA), true);
      assert.equal(await fileExists(configB), true);

      // Run a real SSH command from A -> B using peer alias.
      const resAtoB = await execFileAsync(
        sshClientPath,
        ["-F", configA, "mac-b", 'echo "A_TO_B_OK"'],
        { timeout: 10_000 },
      );
      assert.equal(resAtoB.stdout.trim(), "A_TO_B_OK");

      // Run a real SSH command from B -> A using peer alias.
      const resBtoA = await execFileAsync(
        sshClientPath,
        ["-F", configB, "mac-a", 'echo "B_TO_A_OK"'],
        { timeout: 10_000 },
      );
      assert.equal(resBtoA.stdout.trim(), "B_TO_A_OK");

      // Generic "peer" alias also works.
      const resGeneric = await execFileAsync(
        sshClientPath,
        ["-F", configA, "peer", 'echo "GENERIC_PEER_OK"'],
        { timeout: 10_000 },
      );
      assert.equal(resGeneric.stdout.trim(), "GENERIC_PEER_OK");

      // Disconnecting peer A must automatically disconnect peer B too.
      abortA.abort();
      const [exitA, exitB] = await Promise.all([runA, runB]);
      assert.equal(exitA, 0, `A stderr:\n${errA}`);
      assert.equal(exitB, 0, `B stderr:\n${errB}`);
      assert.match(outA, /Connected to mac-b/);
      assert.doesNotMatch(outA, /sshed v0\.0\.1/);
      assert.match(errA, /sshed v0\.0\.1 — Waiting for a peer/);
      assert.match(outB, /Connected to mac-a/);
      assert.match(errB, /sshed v0\.0\.1 — Waiting for a peer/);
      assert.match(errB, /Disconnected by mac-a/);

      // Both temporary configs must be completely cleaned up.
      assert.equal(await fileExists(configA), false);
      assert.equal(await fileExists(configB), false);
    } finally {
      abortA.abort();
      abortB.abort();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "timeout on a single peer cleanly terminates BOTH peers and removes temp configs",
  { skip: !hasSshd },
  async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-timeout-"));
    const portA = await allocateUdpPort();
    const portB = await allocateUdpPort();
    const configA = path.join(tmp, "a", "sshed", "config");
    const configB = path.join(tmp, "b", "sshed", "config");

    let outB = "";
    let errA = "";
    let errB = "";

    try {
      const runA = runCli(
        [
          "timeout-pair-code",
          "-t",
          "2",
          "--name",
          "alpha",
          "--config",
          configA,
          "--port",
          String(portA),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetPort: portB,
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 100,
          },
          stdout: { isTTY: false, write: () => {} },
          stderr: { isTTY: false, write: (c) => (errA += c) },
        },
      );

      // Peer B sets NO --timeout flag at all.
      const runB = runCli(
        [
          "timeout-pair-code",
          "--name",
          "beta",
          "--config",
          configB,
          "--port",
          String(portB),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetPort: portA,
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 100,
          },
          stdout: { isTTY: false, write: (c) => (outB += c) },
          stderr: { isTTY: false, write: (c) => (errB += c) },
        },
      );

      const [exitA, exitB] = await Promise.all([runA, runB]);
      assert.equal(exitA, 0, `A stderr:\n${errA}`);
      assert.equal(exitB, 0, `B stderr:\n${errB}`);
      assert.match(outB, /expires in/i);
      assert.match(errA, /Session timed out/i);
      assert.match(errB, /Session timed out/i);
      assert.equal(await fileExists(configA), false);
      assert.equal(await fileExists(configB), false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "interactive verification-code pairing matches codes on both peers",
  { skip: !hasSshd },
  async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-sas-"));
    const portA = await allocateUdpPort();
    const portB = await allocateUdpPort();
    const configA = path.join(tmp, "a", "config");
    const configB = path.join(tmp, "b", "config");
    const abortB = new AbortController();

    let seenCodeA = null;
    let seenCodeB = null;
    let resolveConnA;
    let resolveConnB;
    const connA = new Promise((r) => (resolveConnA = r));
    const connB = new Promise((r) => (resolveConnB = r));

    try {
      const runA = runCli(
        [
          "--name",
          "laptop",
          "--config",
          configA,
          "--port",
          String(portA),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetPort: portB,
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 100,
          },
          confirmPair: async ({ verificationCode }) => {
            seenCodeA = verificationCode;
            return true;
          },
          stdout: { isTTY: true, write: () => {} },
          stderr: { isTTY: true, write: () => {} },
          onConnected: resolveConnA,
        },
      );

      const runB = runCli(
        [
          "--name",
          "desktop",
          "--config",
          configB,
          "--port",
          String(portB),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          signal: abortB.signal,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetPort: portA,
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 100,
          },
          confirmPair: async ({ verificationCode }) => {
            seenCodeB = verificationCode;
            return true;
          },
          stdout: { isTTY: true, write: () => {} },
          stderr: { isTTY: true, write: () => {} },
          onConnected: resolveConnB,
        },
      );

      await Promise.all([connA, connB]);
      assert.ok(seenCodeA);
      assert.equal(seenCodeA, seenCodeB);

      abortB.abort();
      const [exitA, exitB] = await Promise.all([runA, runB]);
      assert.equal(exitA, 0);
      assert.equal(exitB, 0);
      assert.equal(await fileExists(configA), false);
      assert.equal(await fileExists(configB), false);
    } finally {
      abortB.abort();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "non-TTY --yes peer pairs with a bare interactive peer and prints the verification code",
  { skip: !hasSshd },
  async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-yes-"));
    const portA = await allocateUdpPort();
    const portB = await allocateUdpPort();
    const configA = path.join(tmp, "agent.conf");
    const configB = path.join(tmp, "mac.conf");
    const abortA = new AbortController();

    let errAgent = "";
    let seenCodeMac = null;
    let resolveConnA;
    let resolveConnB;
    const connA = new Promise((r) => (resolveConnA = r));
    const connB = new Promise((r) => (resolveConnB = r));

    try {
      // Agent side: non-TTY, uses --yes, no shared code.
      const runAgent = runCli(
        [
          "--yes",
          "--name",
          "agent-host",
          "--config",
          configA,
          "--port",
          String(portA),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          signal: abortA.signal,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetPort: portB,
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 100,
          },
          stdin: { isTTY: false },
          stdout: { isTTY: false, write: () => {} },
          stderr: { isTTY: false, write: (c) => (errAgent += c) },
          onConnected: resolveConnA,
        },
      );

      // Human side: bare command (no code, no --yes), interactive confirm.
      const runMac = runCli(
        [
          "--name",
          "other-mac",
          "--config",
          configB,
          "--port",
          String(portB),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetPort: portA,
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 100,
          },
          confirmPair: async ({ verificationCode }) => {
            seenCodeMac = verificationCode;
            return true;
          },
          stdout: { isTTY: true, write: () => {} },
          stderr: { isTTY: true, write: () => {} },
          onConnected: resolveConnB,
        },
      );

      await Promise.all([connA, connB]);
      assert.ok(seenCodeMac);
      assert.ok(
        errAgent.includes(seenCodeMac),
        `Agent stderr should show verification code ${seenCodeMac}:\n${errAgent}`,
      );
      assert.match(errAgent, /Auto-accepted \(--yes\)/);

      const res = await execFileAsync(
        sshClientPath,
        ["-F", configA, "peer", 'echo "AGENT_YES_OK"'],
        { timeout: 10_000 },
      );
      assert.equal(res.stdout.trim(), "AGENT_YES_OK");

      abortA.abort();
      const [exitA, exitB] = await Promise.all([runAgent, runMac]);
      assert.equal(exitA, 0);
      assert.equal(exitB, 0);
      assert.equal(await fileExists(configA), false);
      assert.equal(await fileExists(configB), false);
    } finally {
      abortA.abort();
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "waiting timeout exits cleanly when no peer appears",
  { skip: !hasSshd },
  async () => {
    const port = await allocateUdpPort();
    const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-wait-"));
    let stderr = "";
    try {
      const exitCode = await runCli(
        [
          "--code",
          "lonely-peer",
          "--timeout",
          "0.5",
          "--config",
          path.join(tmp, "config"),
          "--port",
          String(port),
          "--no-sleep-prevent",
        ],
        {
          packageInfo,
          registerSignals: false,
          listenAddress: "127.0.0.1",
          discoveryOptions: {
            bindAddress: "127.0.0.1",
            targetAddresses: ["127.0.0.1"],
            multicastAddress: null,
            intervalMs: 200,
          },
          stdout: { isTTY: false, write: () => {} },
          stderr: { isTTY: false, write: (c) => (stderr += c) },
        },
      );
      assert.equal(exitCode, 0);
      assert.match(stderr, /Timed out waiting for a peer/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "hard-killing (SIGKILL) one process causes the peer process to exit and clean up",
  { skip: !hasSshd },
  async () => {
    const bin = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
    const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-kill-"));
    const udpPort = await allocateUdpPort();
    const configA = path.join(tmp, "a.conf");
    const configB = path.join(tmp, "b.conf");
    const code = `kill-test-${udpPort}`;

    const childA = spawn(
      process.execPath,
      [
        bin,
        code,
        "--name",
        "kill-a",
        "--config",
        configA,
        "--port",
        String(udpPort),
        "--no-sleep-prevent",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const childB = spawn(
      process.execPath,
      [
        bin,
        code,
        "--name",
        "kill-b",
        "--config",
        configB,
        "--port",
        String(udpPort),
        "--no-sleep-prevent",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let errB = "";
    childB.stderr.setEncoding("utf8").on("data", (chunk) => {
      errB += chunk;
    });

    const waitForExit = (child) =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve({ code: child.exitCode, signal: child.signalCode });
          return;
        }
        child.once("exit", (codeVal, signalVal) =>
          resolve({ code: codeVal, signal: signalVal }),
        );
      });

    try {
      const deadline = Date.now() + 8_000;
      while (
        Date.now() < deadline &&
        (!(await fileExists(configA)) || !(await fileExists(configB)))
      ) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(await fileExists(configA), true);
      assert.equal(await fileExists(configB), true);

      const metaA = parseManagedConfigMetadata(await readFile(configA, "utf8"));
      assert.ok(metaA?.runtimeDir);

      // Find child A's sshd listener PID before hard-killing child A.
      const { stdout: psBefore } = await execFileAsync(
        "ps",
        ["-eo", "pid=,args="],
        { timeout: 5_000 },
      );
      const sshdMatch = psBefore
        .split("\n")
        .find((line) => line.includes(metaA.runtimeDir));
      assert.ok(sshdMatch, `Expected sshd running for ${metaA.runtimeDir}`);
      const sshdPidA = Number(sshdMatch.trim().split(/\s+/)[0]);
      assert.ok(Number.isInteger(sshdPidA) && sshdPidA > 1);

      // Hard-kill child A with SIGKILL (no graceful shutdown frame possible).
      childA.kill("SIGKILL");

      const exitB = await Promise.race([
        waitForExit(childB),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Peer B did not exit after peer A SIGKILL")),
            5_000,
          ),
        ),
      ]);

      assert.equal(
        exitB.code,
        1,
        `Expected exit 1 on peer drop, stderr:\n${errB}`,
      );
      assert.match(errB, /Lost connection to kill-a/);
      assert.equal(await fileExists(configB), false);

      // Reaper must also kill child A's sshd and clean up configA + runtimeDir.
      const reapDeadline = Date.now() + 5_000;
      let sshdAlive = true;
      while (Date.now() < reapDeadline) {
        try {
          process.kill(sshdPidA, 0);
          sshdAlive = true;
        } catch {
          sshdAlive = false;
        }
        if (
          !sshdAlive &&
          !(await fileExists(configA)) &&
          !(await fileExists(metaA.runtimeDir))
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(sshdAlive, false, `sshd ${sshdPidA} should be reaped`);
      assert.equal(await fileExists(configA), false);
      assert.equal(await fileExists(metaA.runtimeDir), false);
    } finally {
      try {
        childA.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      try {
        childB.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      await Promise.all([waitForExit(childA), waitForExit(childB)]);
      await rm(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "--stop gracefully terminates BOTH peers and removes temp configs",
  { skip: !hasSshd },
  async () => {
    const bin = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
    const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-stop-e2e-"));
    const udpPort = await allocateUdpPort();
    const configA = path.join(tmp, "a.conf");
    const configB = path.join(tmp, "b.conf");
    const code = `stop-test-${udpPort}`;

    const childA = spawn(
      process.execPath,
      [
        bin,
        code,
        "--name",
        "stop-a",
        "--config",
        configA,
        "--port",
        String(udpPort),
        "--no-sleep-prevent",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const childB = spawn(
      process.execPath,
      [
        bin,
        code,
        "--name",
        "stop-b",
        "--config",
        configB,
        "--port",
        String(udpPort),
        "--no-sleep-prevent",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const waitForExit = (child) =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve({ code: child.exitCode, signal: child.signalCode });
          return;
        }
        child.once("exit", (codeVal, signalVal) =>
          resolve({ code: codeVal, signal: signalVal }),
        );
      });

    try {
      const deadline = Date.now() + 8_000;
      while (
        Date.now() < deadline &&
        (!(await fileExists(configA)) || !(await fileExists(configB)))
      ) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(await fileExists(configA), true);
      assert.equal(await fileExists(configB), true);

      const stopRes = await execFileAsync(
        process.execPath,
        [bin, "--stop", "--config", configA],
        { timeout: 8_000 },
      );
      assert.match(stopRes.stderr, /Stopped sshed session/);

      const [exitA, exitB] = await Promise.all([
        waitForExit(childA),
        waitForExit(childB),
      ]);
      assert.equal(exitA.code, 0);
      assert.equal(exitB.code, 0);
      assert.equal(await fileExists(configA), false);
      assert.equal(await fileExists(configB), false);
    } finally {
      try {
        childA.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      try {
        childB.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      await Promise.all([waitForExit(childA), waitForExit(childB)]);
      await rm(tmp, { recursive: true, force: true });
    }
  },
);
