import os from "node:os";
import path from "node:path";

const HOST_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const TIMEOUT_RE = /^(\d+(?:\.\d+)?)\s*(s|m|h)?$/i;
const PUBLIC_KEY_RE = /^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n\0]*)?$/;

export function parseTimeoutMs(input) {
  if (typeof input !== "string" || input.trim() === "") {
    throw new Error(
      `Invalid timeout "${input}". Expected positive seconds (e.g. 300) or a duration like 5m or 1h.`,
    );
  }
  const match = TIMEOUT_RE.exec(input.trim());
  if (!match) {
    throw new Error(
      `Invalid timeout "${input}". Expected positive seconds (e.g. 300) or a duration like 5m or 1h.`,
    );
  }

  const amount = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  const multiplier = unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000;
  const ms = Math.round(amount * multiplier);

  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(
      `Invalid timeout "${input}". Duration must be greater than 0.`,
    );
  }
  return ms;
}

export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

export function parsePort(input, label = "port") {
  if (typeof input !== "string" || !/^\d+$/.test(input.trim())) {
    throw new Error(
      `Invalid ${label} "${input}". Expected an integer between 1024 and 65535.`,
    );
  }
  const port = Number(input.trim());
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(
      `Invalid ${label} "${input}". Expected an integer between 1024 and 65535.`,
    );
  }
  return port;
}

export function sanitizeHostAlias(raw) {
  if (typeof raw !== "string") {
    return "peer";
  }
  const cleaned = raw
    .trim()
    .replace(/\.local$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-.]+$/, "")
    .slice(0, 64);

  return HOST_ALIAS_RE.test(cleaned) ? cleaned : "peer";
}

export function isValidHostAlias(value) {
  return typeof value === "string" && HOST_ALIAS_RE.test(value);
}

export function isValidUsername(value) {
  return typeof value === "string" && USERNAME_RE.test(value);
}

export function isValidPublicKey(value) {
  return (
    typeof value === "string" &&
    value.length <= 4096 &&
    PUBLIC_KEY_RE.test(value.trim())
  );
}

export function normalizeIp(address) {
  if (typeof address !== "string") {
    return "";
  }
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

export function isValidIpAddress(address) {
  if (typeof address !== "string" || address.length === 0) {
    return false;
  }
  return /^[0-9a-fA-F:.]+$/.test(address);
}

export function quoteSshValue(value) {
  if (typeof value !== "string" || /[\r\n\0"]/.test(value)) {
    throw new Error(
      "SSH config value contains unsupported control characters or quotes.",
    );
  }
  return `"${value}"`;
}

export function defaultConfigPath(env = process.env, homeDir = os.homedir()) {
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  const baseDir = xdgCache
    ? path.resolve(xdgCache)
    : path.join(homeDir, ".cache");
  return path.join(baseDir, "sshed", "config");
}

export function formatDisplayPath(filePath, homeDir = os.homedir()) {
  if (homeDir && filePath.startsWith(`${homeDir}${path.sep}`)) {
    return `~/${filePath.slice(homeDir.length + 1)}`;
  }
  return filePath;
}

export function shellQuoteArg(value) {
  if (/^[a-zA-Z0-9._/~:-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
