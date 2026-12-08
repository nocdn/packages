import dgram from "node:dgram";
import os from "node:os";

import {
  PROTOCOL_VERSION,
  computeDiscoveryTag,
  verifyHexEqual,
} from "./crypto.js";
import { normalizeIp, sanitizeHostAlias } from "./utils.js";

export const DEFAULT_DISCOVERY_PORT = 45821;
export const DEFAULT_MULTICAST_ADDR = "239.255.73.83";
const PEER_ID_RE = /^[0-9a-f]{32}$/;

function ipv4ToUint32(ip) {
  const parts = ip.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  );
}

function uint32ToIpv4(value) {
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join(".");
}

export function getBroadcastAddresses(interfaces = os.networkInterfaces()) {
  const targets = new Set(["255.255.255.255"]);
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) {
      continue;
    }
    for (const entry of entries) {
      if (entry.family !== "IPv4" || entry.internal) {
        continue;
      }
      const ip = ipv4ToUint32(entry.address);
      const mask = ipv4ToUint32(entry.netmask);
      if (ip === null || mask === null) {
        continue;
      }
      const broadcast = (ip | (~mask >>> 0)) >>> 0;
      targets.add(uint32ToIpv4(broadcast));
    }
  }
  return [...targets];
}

export function createBeaconPayload({ peerId, name, controlPort, code }) {
  const payload = {
    proto: PROTOCOL_VERSION,
    peerId,
    name,
    controlPort,
    hasCode: Boolean(code),
  };
  if (code) {
    payload.codeTag = computeDiscoveryTag(code, peerId);
  }
  return Buffer.from(JSON.stringify(payload), "utf8");
}

export function parseBeaconMessage(buffer, { selfPeerId, code }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > 2048) {
    return null;
  }
  let data;
  try {
    data = JSON.parse(buffer.toString("utf8"));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") {
    return null;
  }
  if (data.proto !== PROTOCOL_VERSION) {
    return null;
  }
  if (typeof data.peerId !== "string" || !PEER_ID_RE.test(data.peerId)) {
    return null;
  }
  if (data.peerId === selfPeerId) {
    return null;
  }
  if (
    typeof data.controlPort !== "number" ||
    !Number.isInteger(data.controlPort) ||
    data.controlPort < 1 ||
    data.controlPort > 65535
  ) {
    return null;
  }
  if (typeof data.hasCode !== "boolean") {
    return null;
  }

  if (code) {
    if (!data.hasCode || typeof data.codeTag !== "string") {
      return null;
    }
    const expectedTag = computeDiscoveryTag(code, data.peerId);
    if (!verifyHexEqual(data.codeTag, expectedTag)) {
      return null;
    }
  } else if (data.hasCode) {
    return null;
  }

  return {
    peerId: data.peerId,
    name: sanitizeHostAlias(typeof data.name === "string" ? data.name : "peer"),
    controlPort: data.controlPort,
  };
}

export async function startDiscovery({
  peerId,
  name,
  controlPort,
  code,
  discoveryPort = DEFAULT_DISCOVERY_PORT,
  targetPort = discoveryPort,
  multicastAddress = DEFAULT_MULTICAST_ADDR,
  targetAddresses,
  bindAddress = "0.0.0.0",
  intervalMs = 750,
  onPeer,
}) {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const beacon = createBeaconPayload({ peerId, name, controlPort, code });
  let timer = null;
  let stopped = false;

  const targets = targetAddresses ?? [
    ...new Set([...getBroadcastAddresses(), multicastAddress]),
  ];

  const sendBeacon = () => {
    if (stopped) {
      return;
    }
    for (const target of targets) {
      socket.send(beacon, targetPort, target, () => {
        // Ignore transient per-interface send errors (e.g. unreachable subnet).
      });
    }
  };

  socket.on("message", (msg, rinfo) => {
    if (stopped) {
      return;
    }
    const parsed = parseBeaconMessage(msg, { selfPeerId: peerId, code });
    if (!parsed) {
      return;
    }
    onPeer({
      ...parsed,
      address: normalizeIp(rinfo.address),
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      socket.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      socket.off("error", onError);
      resolve();
    };
    socket.once("error", onError);
    socket.once("listening", onListening);
    socket.bind(discoveryPort, bindAddress);
  });

  socket.on("error", () => {
    // Non-fatal socket errors after bind should not crash an active session.
  });

  try {
    socket.setBroadcast(true);
  } catch {
    // Some restricted sandboxes disallow SO_BROADCAST; multicast/unicast still work.
  }

  if (multicastAddress) {
    try {
      socket.addMembership(multicastAddress);
      socket.setMulticastTTL(1);
      socket.setMulticastLoopback(true);
    } catch {
      // Fall back to subnet broadcast if multicast is unavailable.
    }
  }

  sendBeacon();
  timer = setInterval(sendBeacon, intervalMs);
  timer.unref();

  return {
    stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    },
  };
}
