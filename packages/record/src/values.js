/** Parsers for option values. Each throws a message that names the flag. */

const unitSeconds = new Map([
  ...["h", "hr", "hrs", "hour", "hours"].map((unit) => [unit, 3600]),
  ...["m", "min", "mins", "minute", "minutes"].map((unit) => [unit, 60]),
  ...["s", "sec", "secs", "second", "seconds"].map((unit) => [unit, 1]),
]);

const videoFormats = new Set(["mp4", "mov"]);
const audioFormats = new Set(["mp3", "m4a", "wav", "aiff", "aif", "caf"]);
const formatAliases = new Map([
  ["quicktime", "mov"],
  ["mpeg4", "mp4"],
  ["aac", "m4a"],
]);

const qualities = new Map([
  ...["low", "lowest", "lo", "lq", "small"].map((name) => [name, "low"]),
  ...["high", "highest", "hi", "hq", "best", "max", "maximum"].map((name) => [
    name,
    "high",
  ]),
  // The default sits between the two presets.
  ...["medium", "med", "normal", "standard", "default"].map((name) => [
    name,
    null,
  ]),
]);

/** The media extension a path ends with ("mp3"), or null for anything else. */
export function mediaExtension(filePath) {
  const extension = /\.([a-z0-9]+)$/i.exec(filePath ?? "")?.[1].toLowerCase();
  return videoFormats.has(extension) || audioFormats.has(extension)
    ? extension
    : null;
}

export function isAudioFormat(format) {
  return audioFormats.has(format);
}

export function parseFormat(value, flag) {
  const raw = value.trim().toLowerCase().replace(/^\./, "");
  const format = formatAliases.get(raw) ?? raw;
  if (!videoFormats.has(format) && !audioFormats.has(format)) {
    throw new Error(
      `Option ${flag} must be "mp4" or "mov" for video, or "mp3", "m4a", "wav", "aiff", or "caf" for audio.`,
    );
  }
  return format;
}

export function parseQuality(value, flag) {
  const quality = qualities.get(value.trim().toLowerCase());
  if (quality === undefined) {
    throw new Error(`Option ${flag} must be "low", "medium", or "high".`);
  }
  return quality;
}

export function parseCodec(value, flag) {
  const codec = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (["h264", "x264", "264", "avc"].includes(codec)) {
    return "h264";
  }
  if (["hevc", "h265", "x265", "265"].includes(codec)) {
    return "hevc";
  }
  throw new Error(`Option ${flag} must be "h264" or "hevc".`);
}

/** Accepts "bottom-right", "Right Bottom", "lower_right", and "br". */
export function parseCameraPosition(value, flag) {
  const raw = value.toLowerCase().replace(/[^a-z]/g, "");
  const match =
    /^(?<y>bottom|lower|top|upper)(?<x>left|right)$/.exec(raw) ??
    /^(?<x>left|right)(?<y>bottom|lower|top|upper)$/.exec(raw) ??
    /^(?<y>[bt])(?<x>[lr])$/.exec(raw) ??
    /^(?<x>[lr])(?<y>[bt])$/.exec(raw);
  if (!match) {
    throw new Error(
      `Option ${flag} must be "bottom-right", "bottom-left", "top-right", or "top-left".`,
    );
  }
  const { x, y } = match.groups;
  const vertical = /^(b|bottom|lower)$/.test(y) ? "bottom" : "top";
  return `${vertical}-${x.startsWith("l") ? "left" : "right"}`;
}

export function parseDisplay(value, flag) {
  if (/^(main|primary)$/i.test(value)) {
    return 1;
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Option ${flag} must be a positive integer.`);
  }
  return number;
}

export function parseFps(value, flag) {
  const number = Number(value.trim().replace(/\s*fps$/i, ""));
  if (!Number.isFinite(number) || number <= 0 || number > 120) {
    throw new Error(
      `Option ${flag} must be greater than 0 and no more than 120.`,
    );
  }
  return number;
}

/** A fraction such as 0.5, or the same thing as a percent: 50 or 50%. */
export function parseFraction(value, flag) {
  const raw = value.trim();
  const percent = raw.endsWith("%");
  const number = Number(percent ? raw.slice(0, -1) || NaN : raw);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`Option ${flag} must be greater than 0.`);
  }
  if (number > 100) {
    throw new Error(
      `Option ${flag} must be between 0 and 1, or a percent up to 100.`,
    );
  }
  return percent || number > 1 ? number / 100 : number;
}

/** Seconds from 30, 30s, 1m30s, "5 minutes", or a clock time such as 1:30. */
export function parseDuration(value, flag) {
  const raw = value.trim().toLowerCase();
  const seconds = durationSeconds(raw);
  if (seconds === null) {
    throw new Error(`Option ${flag} must look like 30, 30s, 1m, or 1m30s.`);
  }
  if (seconds <= 0) {
    throw new Error(`Option ${flag} must be greater than 0.`);
  }
  return seconds;
}

function durationSeconds(raw) {
  if (/^\d+(\.\d+)?$/.test(raw)) {
    return Number(raw);
  }
  const clock = /^(?:(\d+):)?(\d+):([0-5]\d)$/.exec(raw);
  if (clock) {
    const [, hours = 0, minutes, seconds] = clock;
    return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  }
  if (!/^(\d+(\.\d+)?\s*[a-z]+\s*)+$/.test(raw)) {
    return null;
  }
  let total = 0;
  for (const [, amount, unit] of raw.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) {
    if (!unitSeconds.has(unit)) {
      return null;
    }
    total += Number(amount) * unitSeconds.get(unit);
  }
  return total;
}

/** True for a length with a unit, such as 30s or 1m30s, but not a bare 30. */
export function isDurationWithUnit(value) {
  const raw = value.toLowerCase();
  return /^\d.*[a-z]$/.test(raw) && durationSeconds(raw) !== null;
}

/**
 * Whether `next` carries on the length in `value` when a shell split it:
 * "30" then "seconds", or "1m" then "30s".
 */
export function continuesDuration(value, next) {
  if (next === undefined) {
    return false;
  }
  const unit = next.toLowerCase();
  if (/^\d+(\.\d+)?$/.test(value)) {
    return unitSeconds.has(unit);
  }
  const last = unitSeconds.get(/([a-z]+)$/i.exec(value)?.[1].toLowerCase());
  const first = unitSeconds.get(/^\d+(?:\.\d+)?([a-z]+)/.exec(unit)?.[1]);
  return last !== undefined && first !== undefined && first < last;
}

export function parseRegion(value, flag) {
  const parts = value
    .trim()
    .split(/\s*[,x\s]\s*/i)
    .map((part) => (part === "" ? NaN : Number(part)));
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) {
    throw new Error(`Option ${flag} must look like x,y,w,h in display points.`);
  }
  const [x, y, width, height] = parts;
  if (width <= 0 || height <= 0) {
    throw new Error(`Option ${flag} width and height must be greater than 0.`);
  }
  return { x, y, width, height };
}

/** Bits per second from 8m, 8 Mbps, 8000k, or 8000000. */
export function parseBitrate(value, flag) {
  const match =
    /^(\d+(?:\.\d+)?|\.\d+)\s*([km]?)(?:b|bps|bit|bits|bit\/s|b\/s)?$/.exec(
      value.trim().toLowerCase(),
    );
  const multiplier = { "": 1, k: 1_000, m: 1_000_000 }[match?.[2]];
  const bitrate = Math.round(Number(match?.[1]) * multiplier);
  if (!match || bitrate <= 0) {
    throw new Error(
      `Option ${flag} must be a bitrate such as 8m, 8000k, or 8000000.`,
    );
  }
  return bitrate;
}
