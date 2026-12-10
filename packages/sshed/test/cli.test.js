import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../src/cli.js";
import {
  computeCodeProof,
  computeDiscoveryTag,
  decryptFrame,
  deriveSessionKeys,
  encryptFrame,
  generatePeerId,
  generateX25519KeyPair,
  importX25519PublicKey,
  verifyHexEqual,
} from "../src/crypto.js";
import {
  createBeaconPayload,
  getBroadcastAddresses,
  parseBeaconMessage,
} from "../src/discovery.js";
import {
  encodeStreamPreface,
  generateJoinCode,
  generateStreamToken,
  normalizeJoinTarget,
  parseQuickTunnelHostname,
  readStreamPreface,
} from "../src/external.js";
import { performHandshake } from "../src/protocol.js";
import {
  buildClientSshConfig,
  buildSshdConfig,
  parseManagedConfigMetadata,
} from "../src/sshd.js";
import {
  defaultConfigPath,
  formatDisplayPath,
  formatDuration,
  isValidPublicKey,
  parsePort,
  parseTimeoutMs,
  sanitizeHostAlias,
  shellQuoteArg,
} from "../src/utils.js";

const packageInfo = {
  name: "@nocdn/sshed",
  version: "0.0.1",
  description:
    "Open a temporary peer-to-peer SSH connection between two devices on your local network.",
  bin: { sshed: "bin/cli.js" },
};

async function invoke(args, overrides = {}) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(args, {
    packageInfo,
    registerSignals: false,
    stdin: { isTTY: false },
    stdout: { isTTY: false, write: (chunk) => (stdout += chunk) },
    stderr: { isTTY: false, write: (chunk) => (stderr += chunk) },
    ...overrides,
  });
  return { exitCode, stdout, stderr };
}

test("prints version and help", async () => {
  assert.deepEqual(await invoke(["-v"]), {
    exitCode: 0,
    stdout: "0.0.1\n",
    stderr: "",
  });

  const help = await invoke(["--help"]);
  assert.equal(help.exitCode, 0);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /--timeout/);
  assert.match(help.stdout, /--code/);
  assert.match(help.stdout, /--yes/);
  assert.match(help.stdout, /--stop/);
  assert.match(help.stdout, /--man/);
  assert.match(help.stdout, /--external/);
  assert.match(help.stdout, /--join/);
  assert.match(help.stdout, /Pairing modes:/);
  assert.match(help.stdout, /Using the connection:/);
  assert.match(help.stdout, /AI agent workflow:/);
  assert.match(help.stdout, /Teardown & lifecycle:/);
  assert.match(help.stdout, /Exit codes:/);

  const man = await invoke(["--man"]);
  assert.equal(man.exitCode, 0);
  assert.equal(man.stderr, "");
  assert.match(man.stdout, /SSHED\(1\)/);
  assert.match(man.stdout, /PAIRING MODES/);
  assert.match(man.stdout, /DIFFERENT NETWORKS/);
  assert.match(man.stdout, /AI AGENT WORKFLOW/);
  assert.match(man.stdout, /HOW IT WORKS/);
  assert.match(man.stdout, /SECURITY MODEL/);
  assert.match(man.stdout, /TROUBLESHOOTING/);
});

test("rejects invalid flags and arguments with exit code 2", async () => {
  const unknown = await invoke(["--nope"]);
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.stderr, /Unknown option '--nope'/);

  const tooMany = await invoke(["one", "two"]);
  assert.equal(tooMany.exitCode, 2);
  assert.match(tooMany.stderr, /at most one shared code/i);

  const duplicateCode = await invoke(["one", "--code", "two"]);
  assert.equal(duplicateCode.exitCode, 2);
  assert.match(duplicateCode.stderr, /not both/i);

  const badTimeout = await invoke(["--code", "abc", "--timeout", "0"]);
  assert.equal(badTimeout.exitCode, 2);
  assert.match(badTimeout.stderr, /Invalid timeout/i);

  const badPort = await invoke(["--code", "abc", "--port", "80"]);
  assert.equal(badPort.exitCode, 2);
  assert.match(badPort.stderr, /Invalid port/i);

  const badName = await invoke(["--code", "abc", "--name", "bad host\nname"]);
  assert.equal(badName.exitCode, 2);
  assert.match(badName.stderr, /invalid --name/i);

  const badStop = await invoke(["--stop", "--yes"]);
  assert.equal(badStop.exitCode, 2);
  assert.match(badStop.stderr, /--stop can only be combined with --config/i);

  const nonTtyWithoutCode = await invoke([]);
  assert.equal(nonTtyWithoutCode.exitCode, 2);
  assert.match(nonTtyWithoutCode.stderr, /--yes/);
  assert.match(nonTtyWithoutCode.stderr, /--code/);
  const hostAndJoin = await invoke(["--external", "--join", "calm-river"]);
  assert.equal(hostAndJoin.exitCode, 2);
  assert.match(hostAndJoin.stderr, /not both/);

  const joinWithPort = await invoke([
    "--join",
    "calm-river",
    "123456",
    "--port",
    "50000",
  ]);
  assert.equal(joinWithPort.exitCode, 2);
  assert.match(joinWithPort.stderr, /--port only applies/);

  const joinWithoutCode = await invoke(["--join", "calm-river"]);
  assert.equal(joinWithoutCode.exitCode, 2);
  assert.match(joinWithoutCode.stderr, /--join needs the code/);

  const badJoinTarget = await invoke(["--join", "bad host!", "123456"]);
  assert.equal(badJoinTarget.exitCode, 2);
  assert.match(badJoinTarget.stderr, /Invalid tunnel address/);

  const stopExternal = await invoke(["--stop", "--external"]);
  assert.equal(stopExternal.exitCode, 2);

  const noCloudflared = await invoke(["--external"], {
    externalTransport: {
      findCloudflared: async () => {
        throw new Error("needs cloudflared");
      },
    },
  });
  assert.equal(noCloudflared.exitCode, 1);
  assert.match(noCloudflared.stderr, /needs cloudflared/);
});

test("external helpers normalize join targets, parse tunnel URLs, and read stream prefaces", async () => {
  const words = "calm-river-blue-sky.trycloudflare.com";
  assert.equal(normalizeJoinTarget(`https://${words.toUpperCase()}/`), words);
  assert.equal(normalizeJoinTarget("calm-river-blue-sky"), words);
  assert.equal(normalizeJoinTarget(` ${words} `), words);
  assert.equal(normalizeJoinTarget("sshed.example.com"), "sshed.example.com");
  assert.throws(() => normalizeJoinTarget("bad host"));
  assert.throws(() => normalizeJoinTarget("-bad.example.com"));
  assert.throws(() => normalizeJoinTarget("https://"));

  assert.equal(parseQuickTunnelHostname(`INF |  https://${words}  |`), words);
  assert.equal(
    parseQuickTunnelHostname("https://x.trycloudflare.com.evil.example"),
    null,
  );
  assert.match(generateJoinCode(), /^\d{6}$/);

  // SSH's first bytes often share a chunk with the preface; they must stay
  // on the stream and must not leak into the stream id.
  const token = generateStreamToken();
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const accepted = new Promise((resolve) =>
      server.once("connection", resolve),
    );
    const client = net.connect(server.address().port, "127.0.0.1");
    client.write(
      Buffer.concat([encodeStreamPreface(token), Buffer.from("SSH-2.0-x")]),
    );
    const socket = await accepted;
    const preface = await readStreamPreface(socket);
    assert.equal(preface.magicOk, true);
    assert.equal(preface.token.toString("hex"), token);
    assert.deepEqual(preface.id, Buffer.alloc(16));
    const rest = await new Promise((resolve) => {
      socket.once("data", resolve);
      socket.resume();
    });
    assert.equal(rest.toString(), "SSH-2.0-x");
    client.destroy();
    socket.destroy();
  } finally {
    server.close();
  }
});

test("refuses to overwrite an unmanaged existing --config without --force", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-test-"));
  try {
    const existing = path.join(tmp, "my_ssh_config");
    await writeFile(existing, "Host prod\n  HostName 10.0.0.1\n", "utf8");
    const result = await invoke(["--code", "abc", "--config", existing]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /Refusing to overwrite/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("--stop handles missing config, unmanaged files, and stale sessions", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "sshed-stop-test-"));
  try {
    const missing = path.join(tmp, "missing.conf");
    const missingRes = await invoke(["--stop", "--config", missing]);
    assert.equal(missingRes.exitCode, 0);
    assert.match(missingRes.stderr, /No active sshed session/i);

    const unmanaged = path.join(tmp, "unmanaged.conf");
    await writeFile(unmanaged, "Host prod\n  HostName 10.0.0.1\n", "utf8");
    const unmanagedRes = await invoke(["--stop", "--config", unmanaged]);
    assert.equal(unmanagedRes.exitCode, 1);
    assert.match(unmanagedRes.stderr, /not created by sshed/i);

    const staleDir = await mkdtemp(path.join(os.tmpdir(), "sshed-stale-"));
    const staleConfig = path.join(tmp, "sshed", "config");
    const cfgText = buildClientSshConfig({
      peerAlias: "studio",
      peerAddress: "127.0.0.1",
      peerPort: 54321,
      peerUsername: "alice",
      clientPrivateKeyPath: path.join(staleDir, "client_key"),
      knownHostsPath: path.join(staleDir, "known_hosts"),
      controlPath: path.join(staleDir, "cm"),
      sessionId: "dead-beef",
      pid: 999999999,
      runtimeDir: staleDir,
    });
    const meta = parseManagedConfigMetadata(cfgText);
    assert.deepEqual(meta, {
      sessionId: "dead-beef",
      pid: 999999999,
      runtimeDir: staleDir,
    });

    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(path.dirname(staleConfig), { recursive: true }),
    );
    await writeFile(staleConfig, cfgText, "utf8");

    const staleRes = await invoke(["--stop", "--config", staleConfig]);
    assert.equal(staleRes.exitCode, 0);
    assert.match(staleRes.stderr, /Cleaned up stale sshed session/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("the executable runs --help and --version", () => {
  const bin = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
  const helpResult = spawnSync(process.execPath, [bin, "--help"], {
    encoding: "utf8",
  });
  assert.equal(helpResult.status, 0);
  assert.match(helpResult.stdout, /Usage:/);

  const versionResult = spawnSync(process.execPath, [bin, "--version"], {
    encoding: "utf8",
  });
  assert.equal(versionResult.status, 0);
  assert.match(versionResult.stdout, /^\d+\.\d+\.\d+\n$/);
});

test("utils parse timeouts, durations, hostnames, and paths", () => {
  assert.equal(parseTimeoutMs("60"), 60_000);
  assert.equal(parseTimeoutMs("30s"), 30_000);
  assert.equal(parseTimeoutMs("5m"), 300_000);
  assert.equal(parseTimeoutMs("1.5h"), 5_400_000);
  assert.throws(() => parseTimeoutMs("-10"));
  assert.throws(() => parseTimeoutMs("abc"));

  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(300_000), "5m");
  assert.equal(formatDuration(305_000), "5m 5s");
  assert.equal(formatDuration(5_400_000), "1h 30m");

  assert.equal(parsePort("45821"), 45821);
  assert.throws(() => parsePort("22"));
  assert.throws(() => parsePort("70000"));

  assert.equal(sanitizeHostAlias("MacBook-Pro.local"), "macbook-pro");
  assert.equal(sanitizeHostAlias("Bartosz's Studio!"), "bartosz-s-studio");
  assert.equal(sanitizeHostAlias("!!!"), "peer");

  assert.equal(
    isValidPublicKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData test"),
    true,
  );
  assert.equal(
    isValidPublicKey("ssh-ed25519 AAAA\nHost *\n  ProxyCommand evil"),
    false,
  );
  assert.equal(isValidPublicKey("ssh-rsa AAAA"), false);

  assert.equal(
    defaultConfigPath({}, "/Users/alice"),
    path.join("/Users/alice", ".cache", "sshed", "config"),
  );
  assert.equal(
    defaultConfigPath({ XDG_CACHE_HOME: "/tmp/xdg" }, "/Users/alice"),
    path.join("/tmp/xdg", "sshed", "config"),
  );
  assert.equal(
    formatDisplayPath("/Users/alice/.cache/sshed/config", "/Users/alice"),
    "~/.cache/sshed/config",
  );
  assert.equal(shellQuoteArg("~/.cache/sshed/config"), "~/.cache/sshed/config");
  assert.equal(shellQuoteArg("/tmp/my path/config"), "'/tmp/my path/config'");
});

test("crypto derives identical keys and SAS code, authenticates frames, and rejects tampering", () => {
  const peerA = generatePeerId();
  const peerB = generatePeerId();
  const kpA = generateX25519KeyPair();
  const kpB = generateX25519KeyPair();

  const keysA = deriveSessionKeys({
    privateKey: kpA.privateKey,
    peerPublicKey: importX25519PublicKey(kpB.publicKeyBase64),
    initiatorPeerId: peerA,
    responderPeerId: peerB,
    initiatorPubKeyBase64: kpA.publicKeyBase64,
    responderPubKeyBase64: kpB.publicKeyBase64,
  });
  const keysB = deriveSessionKeys({
    privateKey: kpB.privateKey,
    peerPublicKey: importX25519PublicKey(kpA.publicKeyBase64),
    initiatorPeerId: peerA,
    responderPeerId: peerB,
    initiatorPubKeyBase64: kpA.publicKeyBase64,
    responderPubKeyBase64: kpB.publicKeyBase64,
  });

  assert.equal(keysA.verificationCode, keysB.verificationCode);
  assert.match(keysA.verificationCode, /^\d{3}-\d{3}$/);
  assert.deepEqual(
    keysA.initiatorToResponderKey,
    keysB.initiatorToResponderKey,
  );
  assert.deepEqual(
    keysA.responderToInitiatorKey,
    keysB.responderToInitiatorKey,
  );

  const plaintext = Buffer.from('{"type":"ping"}', "utf8");
  const encrypted = encryptFrame(
    keysA.initiatorToResponderKey,
    0n,
    keysA.transcriptSalt,
    plaintext,
  );
  const decrypted = decryptFrame(
    keysB.initiatorToResponderKey,
    0n,
    keysB.transcriptSalt,
    encrypted,
  );
  assert.deepEqual(decrypted, plaintext);

  // Wrong counter fails authentication.
  assert.throws(() =>
    decryptFrame(
      keysB.initiatorToResponderKey,
      1n,
      keysB.transcriptSalt,
      encrypted,
    ),
  );

  // Tampered ciphertext fails authentication.
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() =>
    decryptFrame(
      keysB.initiatorToResponderKey,
      0n,
      keysB.transcriptSalt,
      tampered,
    ),
  );

  // Code proof matches for equal codes and differs for wrong codes.
  const proofGood = computeCodeProof({
    code: "secret-42",
    transcriptSalt: keysA.transcriptSalt,
    authContext: keysA.authContext,
    role: "initiator",
  });
  const proofCheck = computeCodeProof({
    code: "secret-42",
    transcriptSalt: keysB.transcriptSalt,
    authContext: keysB.authContext,
    role: "initiator",
  });
  const proofWrong = computeCodeProof({
    code: "wrong-code",
    transcriptSalt: keysB.transcriptSalt,
    authContext: keysB.authContext,
    role: "initiator",
  });
  assert.equal(verifyHexEqual(proofGood, proofCheck), true);
  assert.equal(verifyHexEqual(proofGood, proofWrong), false);
});

test("discovery beacons match codes safely and compute subnet broadcasts", () => {
  const broadcasts = getBroadcastAddresses({
    lo0: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        internal: true,
      },
    ],
    en0: [
      {
        address: "192.168.1.42",
        netmask: "255.255.255.0",
        family: "IPv4",
        internal: false,
      },
    ],
  });
  assert.ok(broadcasts.includes("255.255.255.255"));
  assert.ok(broadcasts.includes("192.168.1.255"));

  const selfId = generatePeerId();
  const otherId = generatePeerId();
  const beaconWithCode = createBeaconPayload({
    peerId: otherId,
    name: "Studio.local",
    controlPort: 51234,
    code: "home-77",
  });

  // Plaintext code must never appear in the beacon.
  assert.equal(beaconWithCode.toString("utf8").includes("home-77"), false);
  assert.equal(
    beaconWithCode
      .toString("utf8")
      .includes(computeDiscoveryTag("home-77", otherId)),
    true,
  );

  assert.deepEqual(
    parseBeaconMessage(beaconWithCode, { selfPeerId: selfId, code: "home-77" }),
    { peerId: otherId, name: "studio", controlPort: 51234 },
  );
  assert.equal(
    parseBeaconMessage(beaconWithCode, { selfPeerId: selfId, code: "wrong" }),
    null,
  );
  assert.equal(
    parseBeaconMessage(beaconWithCode, { selfPeerId: selfId, code: null }),
    null,
  );
  assert.equal(
    parseBeaconMessage(beaconWithCode, {
      selfPeerId: otherId,
      code: "home-77",
    }),
    null,
  );
});

test("sshd and client SSH config builders format safe configs", () => {
  const sshdCfg = buildSshdConfig({
    port: 54321,
    hostKeyPath: "/tmp/sshed-1/host_key",
    authorizedKeysPath: "/tmp/sshed-1/authorized_keys",
    username: "alice",
    envPath: "/opt/homebrew/bin:/usr/bin:/bin",
  });
  assert.match(sshdCfg, /Port 54321/);
  assert.match(sshdCfg, /AllowUsers alice/);
  assert.match(sshdCfg, /PasswordAuthentication no/);
  assert.match(sshdCfg, /SetEnv "PATH=\/opt\/homebrew\/bin:\/usr\/bin:\/bin"/);

  const clientCfg = buildClientSshConfig({
    peerAlias: "studio",
    peerAddress: "192.168.1.42",
    peerPort: 54321,
    peerUsername: "alice",
    clientPrivateKeyPath: "/tmp/sshed-1/client_key",
    knownHostsPath: "/tmp/sshed-1/known_hosts",
    controlPath: "/tmp/sshed-1/cm",
    sessionId: "aaaa-bbbb",
  });
  assert.match(clientCfg, /^# Temporary SSH config managed by @nocdn\/sshed/m);
  assert.match(clientCfg, /^Host studio peer$/m);
  assert.match(clientCfg, /StrictHostKeyChecking yes/);
  assert.match(clientCfg, /BatchMode yes/);
  assert.match(clientCfg, /ControlMaster auto/);
});

async function createSocketPair() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const serverSocketPromise = new Promise((resolve) =>
    server.once("connection", resolve),
  );
  const clientSocket = net.createConnection({ host: "127.0.0.1", port });
  await new Promise((resolve) => clientSocket.once("connect", resolve));
  const serverSocket = await serverSocketPromise;
  server.close();
  return { clientSocket, serverSocket };
}

test("protocol handshake authenticates matching codes and rejects mismatched codes", async () => {
  const { clientSocket, serverSocket } = await createSocketPair();
  const idA = generatePeerId();
  const idB = generatePeerId();

  const [resA, resB] = await Promise.all([
    performHandshake({
      socket: clientSocket,
      isInitiator: true,
      selfPeerId: idA,
      selfName: "mac-a",
      code: "pair-123",
    }),
    performHandshake({
      socket: serverSocket,
      isInitiator: false,
      selfPeerId: idB,
      selfName: "mac-b",
      code: "pair-123",
    }),
  ]);

  assert.equal(resA.peerName, "mac-b");
  assert.equal(resB.peerName, "mac-a");
  assert.equal(resA.verificationCode, resB.verificationCode);

  await resA.channel.send({ type: "ping", value: 42 });
  const received = await resB.channel.nextMessage({ timeoutMs: 2_000 });
  assert.deepEqual(received, { type: "ping", value: 42 });

  resA.channel.destroy();
  resB.channel.destroy();

  // Mismatched code fails on both sides.
  const pair2 = await createSocketPair();
  const [failA, failB] = await Promise.allSettled([
    performHandshake({
      socket: pair2.clientSocket,
      isInitiator: true,
      selfPeerId: generatePeerId(),
      selfName: "mac-a",
      code: "right-code",
    }),
    performHandshake({
      socket: pair2.serverSocket,
      isInitiator: false,
      selfPeerId: generatePeerId(),
      selfName: "mac-b",
      code: "wrong-code",
    }),
  ]);
  assert.equal(failA.status, "rejected");
  assert.equal(failB.status, "rejected");
});

test("protocol interactive handshake cancels cleanly when one peer declines", async () => {
  const { clientSocket, serverSocket } = await createSocketPair();
  let codeA = null;
  let codeB = null;

  const [resA, resB] = await Promise.allSettled([
    performHandshake({
      socket: clientSocket,
      isInitiator: true,
      selfPeerId: generatePeerId(),
      selfName: "mac-a",
      code: null,
      confirmPair: async ({ verificationCode }) => {
        codeA = verificationCode;
        return false;
      },
    }),
    performHandshake({
      socket: serverSocket,
      isInitiator: false,
      selfPeerId: generatePeerId(),
      selfName: "mac-b",
      code: null,
      confirmPair: async ({ verificationCode, signal }) => {
        codeB = verificationCode;
        await new Promise((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", resolve, { once: true });
        });
        return false;
      },
    }),
  ]);

  assert.equal(codeA, codeB);
  assert.equal(resA.status, "rejected");
  assert.equal(resB.status, "rejected");
  assert.match(resA.reason.message, /declined/i);
  assert.match(resB.reason.message, /declined/i);
});
