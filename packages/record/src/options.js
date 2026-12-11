import os from "node:os";
import path from "node:path";
import process from "node:process";

import {
  continuesDuration,
  isAudioFormat,
  isDurationWithUnit,
  mediaExtension,
  parseBitrate,
  parseCameraPosition,
  parseCodec,
  parseDisplay,
  parseDuration,
  parseFormat,
  parseFps,
  parseFraction,
  parseQuality,
  parseRegion,
} from "./values.js";

// This CLI does not use parseArgs from node:util: it takes options whose value
// is optional (--region, --camera, --mic), plain words (record mic), and many
// spellings of each option, none of which strict parseArgs can express.

// Names people use for each thing that can be recorded. The only-, no-, and
// with- variants of every name are generated from these lists.
const microphoneNames = [
  "microphone",
  "microphone-audio",
  "mic-audio",
  "voice",
];
const systemNames = [
  "internal",
  "internal-audio",
  "internal-sound",
  "system",
  "system-audio",
  "system-sound",
  "computer",
  "computer-audio",
  "computer-sound",
  "desktop-audio",
  "device-audio",
  "mac-audio",
];
const audioNames = ["audio", "sound"];
const screenNames = ["screen", "display", "monitor"];
const windowNames = ["window", "app", "application", "program"];
const regionNames = ["region", "area", "rect", "rectangle", "selection"];
const cameraNames = ["camera", "cam", "webcam", "face-cam"];
const cursorNames = ["cursor", "mouse", "pointer", "mouse-cursor"];

// These work as plain words (record mics) and as flags (--list-mics).
const commandNames = {
  mics: ["mics", "microphones", "list-mics", "list-microphones"],
  windows: ["windows", "apps", "list-windows", "list-apps"],
  cameras: ["cameras", "webcams", "cams", "list-cameras", "list-webcams"],
  displays: [
    "displays",
    "screens",
    "monitors",
    "list-displays",
    "list-screens",
    "list-monitors",
  ],
  devices: ["devices", "list-devices", "list"],
  permissions: ["permissions", "permission", "perms", "check-permissions"],
};

const only = (names) =>
  names.flatMap((name) => [`only-${name}`, `${name}-only`, `just-${name}`]);
const on = (names) =>
  names.flatMap((name) => [
    `with-${name}`,
    `include-${name}`,
    `add-${name}`,
    `enable-${name}`,
  ]);
const off = (names) =>
  names.flatMap((name) => [
    `no-${name}`,
    `without-${name}`,
    `disable-${name}`,
    `exclude-${name}`,
    `${name}-off`,
  ]);
const mute = (names) => names.map((name) => `mute-${name}`);

/**
 * Every option. `names` lists its spellings, `short` its one-letter form, and
 * `value` is "required" or "optional" when it takes one. `accepts` limits which
 * following arguments an optional value may claim, `off` names the option that
 * `--name=false` means, and `apply` records what was asked for in the request.
 */
const optionTable = [
  { names: ["help"], short: ["h"], apply: (r) => (r.help = true) },
  { names: ["version"], short: ["v", "V"], apply: (r) => (r.version = true) },
  ...Object.entries(commandNames).map(([command, names]) => ({
    names,
    apply: (r) => setCommand(r, command),
  })),

  // Audio sources.
  {
    names: ["mic"],
    short: ["m"],
    value: "optional",
    off: "no-mic",
    apply(r, value, flag) {
      if (value === null) {
        r.named.set("microphone", flag);
      } else if (/^(none|off|false)$/i.test(value)) {
        drop(r, "microphone", flag);
      } else {
        r.microphoneName = value;
        add(r, "microphone");
      }
    },
  },
  {
    names: microphoneNames,
    value: "optional",
    off: "no-mic",
    apply(r, value, flag) {
      r.named.set("microphone", flag);
      r.microphoneName = value ?? r.microphoneName;
    },
  },
  {
    names: only(["mic", ...microphoneNames]),
    value: "optional",
    apply(r, value, flag) {
      r.only.set("microphone", flag);
      r.named.set("microphone", flag);
      r.microphoneName = value ?? r.microphoneName;
    },
  },
  {
    names: on(["mic", ...microphoneNames]),
    value: "optional",
    apply(r, value) {
      add(r, "microphone");
      r.microphoneName = value ?? r.microphoneName;
    },
  },
  {
    names: ["mic-name", "mic-device", "microphone-name", "microphone-device"],
    value: "required",
    apply(r, value) {
      add(r, "microphone");
      r.microphoneName = value;
    },
  },
  {
    names: ["mic", ...microphoneNames].flatMap((name) => [
      ...off([name]),
      ...mute([name]),
    ]),
    apply: (r, _value, flag) => drop(r, "microphone", flag),
  },
  {
    names: systemNames,
    short: ["i"],
    off: "no-system-audio",
    apply: (r, _value, flag) => r.named.set("system", flag),
  },
  {
    names: only(systemNames),
    apply(r, _value, flag) {
      r.only.set("system", flag);
      r.named.set("system", flag);
    },
  },
  { names: on(systemNames), apply: (r) => add(r, "system") },
  {
    names: [...off(systemNames), ...mute(systemNames)],
    apply: (r, _value, flag) => drop(r, "system", flag),
  },
  {
    names: [
      "both",
      ...only(["both"]),
      "both-audio",
      "all-audio",
      "mic-and-internal",
      "internal-and-mic",
      "mic-and-system",
      "system-and-mic",
    ],
    apply: (r, _value, flag) => (r.both = flag),
  },
  {
    names: [...audioNames, "audio-source", "audio-sources"],
    value: "optional",
    accepts: (next) => audioSources(next) !== null,
    off: "no-audio",
    apply(r, value, flag) {
      if (nameAudioSources(r, value, flag)) {
        r.audio = flag;
        r.audioNamed = flag;
      }
    },
  },
  {
    names: only(audioNames),
    short: ["a"],
    value: "optional",
    accepts: (next) => audioSources(next) !== null,
    apply(r, value, flag) {
      r.only.set("audio", flag);
      r.audio = flag;
      nameAudioSources(r, value, flag);
    },
  },
  { names: on(audioNames), apply: (r, _value, flag) => (r.audio = flag) },
  {
    names: [...off(audioNames), ...mute(audioNames), "mute", "muted", "silent"],
    apply: (r, _value, flag) => dropAudio(r, flag),
  },
  {
    names: [
      "separate-audio-tracks",
      "separate-audio",
      "separate-tracks",
      "separate",
      "split-audio-tracks",
      "split-audio",
      "split-tracks",
      "split",
      "multi-track",
    ],
    apply: (r) => (r.separateAudioTracks = true),
  },

  // Picture.
  {
    names: screenNames.filter((name) => name !== "display").concat("video"),
    value: "optional",
    accepts: isFreeText,
    off: "no-screen",
    apply(r, value, flag) {
      r.screen = flag;
      r.display = value === null ? r.display : parseDisplay(value, flag);
    },
  },
  {
    names: ["display"],
    value: "optional",
    accepts: isFreeText,
    apply(r, value, flag) {
      r[value === null ? "screen" : "displayNamed"] = flag;
      r.display = value === null ? r.display : parseDisplay(value, flag);
    },
  },
  {
    names: only(screenNames),
    value: "optional",
    accepts: isFreeText,
    apply(r, value, flag) {
      r.only.set("screen", flag);
      r.screen = flag;
      r.display = value === null ? r.display : parseDisplay(value, flag);
    },
  },
  {
    names: only(["video"]),
    apply: (r, _value, flag) => r.only.set("video", flag),
  },
  {
    names: on([...screenNames, "video"]),
    apply: (r, _value, flag) => (r.screen = flag),
  },
  { names: off(screenNames), apply: (r, _value, f) => (r.noScreen = f) },
  { names: off(["video"]), apply: (r, _value, flag) => (r.noVideo = flag) },
  {
    names: [...windowNames, ...only(windowNames)],
    short: ["w"],
    value: "required",
    apply(r, value, flag) {
      r.windowName = value;
      r.window = flag;
    },
  },
  {
    names: [...regionNames, ...only(regionNames), "crop"],
    value: "optional",
    apply(r, value, flag) {
      r.region = value === null ? "interactive" : parseRegion(value, flag);
      r.regionNamed = flag;
    },
  },
  {
    names: [...cameraNames, ...on(cameraNames)],
    short: ["c"],
    value: "optional",
    off: "no-camera",
    apply(r, value, flag) {
      r.camera = flag;
      r.cameraName = value ?? r.cameraName;
    },
  },
  {
    names: ["camera-name", "camera-device"],
    value: "required",
    apply(r, value, flag) {
      r.camera = flag;
      r.cameraName = value;
    },
  },
  {
    names: only(cameraNames),
    value: "optional",
    apply(r, value, flag) {
      r.only.set("camera", flag);
      r.cameraName = value ?? r.cameraName;
    },
  },
  {
    names: off(cameraNames),
    apply(r, _value, flag) {
      r.camera = null;
      r.noCamera = flag;
    },
  },
  {
    names: ["camera-size", "cam-size", "webcam-size", "face-cam-size"],
    value: "required",
    apply: (r, value, flag) => (r.cameraSize = parseFraction(value, flag)),
  },
  {
    names: [
      "camera-position",
      "camera-pos",
      "camera-corner",
      "cam-position",
      "webcam-position",
      "face-cam-position",
    ],
    value: "required",
    apply: (r, value, flag) =>
      (r.cameraPosition = parseCameraPosition(value, flag)),
  },
  {
    names: [
      ...cursorNames,
      ...on(cursorNames),
      ...cursorNames.map((name) => `show-${name}`),
    ],
    off: "no-cursor",
    apply: (r) => (r.cursor = true),
  },
  {
    names: [...off(cursorNames), ...cursorNames.map((name) => `hide-${name}`)],
    apply: (r) => (r.cursor = false),
  },

  // Timing.
  {
    names: [
      "for",
      "duration",
      "time",
      "length",
      "seconds",
      "limit",
      "time-limit",
      "max-duration",
      "record-for",
      "stop-after",
    ],
    short: ["t"],
    value: "required",
    duration: true,
    apply: (r, value, flag) => (r.forSeconds = parseDuration(value, flag)),
  },
  {
    names: ["in", "delay", "countdown", "wait", "start-in", "start-after"],
    value: "required",
    duration: true,
    apply: (r, value, flag) => (r.inSeconds = parseDuration(value, flag)),
  },

  // Encoding.
  {
    names: ["format", "container", "file-type", "extension", "ext"],
    short: ["f"],
    value: "required",
    apply: (r, value, flag) => (r.format = parseFormat(value, flag)),
  },
  ...["mp4", "mov", "mp3", "m4a", "wav"].map((format) => ({
    names: [format],
    apply: (r) => (r.format = format),
  })),
  {
    names: ["codec", "video-codec", "encoder"],
    value: "required",
    apply: (r, value, flag) => (r.codec = parseCodec(value, flag)),
  },
  { names: ["hevc", "h265", "x265"], apply: (r) => (r.codec = "hevc") },
  { names: ["h264", "x264", "avc"], apply: (r) => (r.codec = "h264") },
  {
    names: ["quality", "preset"],
    value: "required",
    apply: (r, value, flag) => (r.quality = parseQuality(value, flag)),
  },
  {
    names: ["high-quality", "hq", "best-quality"],
    apply: (r) => (r.quality = "high"),
  },
  { names: ["low-quality", "lq"], apply: (r) => (r.quality = "low") },
  {
    names: ["scale", "resize"],
    value: "required",
    apply: (r, value, flag) => (r.scale = parseFraction(value, flag)),
  },
  {
    names: ["fps", "framerate", "frames-per-second"],
    value: "required",
    apply: (r, value, flag) => (r.fps = parseFps(value, flag)),
  },
  {
    names: ["video-bitrate", "bitrate"],
    value: "required",
    apply: (r, value, flag) => (r.videoBitrate = parseBitrate(value, flag)),
  },
  {
    names: ["audio-bitrate"],
    value: "required",
    apply: (r, value, flag) => (r.audioBitrate = parseBitrate(value, flag)),
  },

  // Destination.
  {
    names: [
      "output",
      "out",
      "file",
      "output-file",
      "path",
      "save-as",
      "save-to",
      "save",
      "to",
      "destination",
      "dest",
    ],
    short: ["o"],
    value: "required",
    apply: (r, value) => (r.output = value),
  },
  {
    names: ["name", "filename"],
    value: "required",
    apply: (r, value) => (r.fileName = value),
  },
  {
    names: [
      "location",
      "directory",
      "dir",
      "folder",
      "save-in",
      "output-dir",
      "output-directory",
      "output-folder",
      "out-dir",
    ],
    value: "required",
    apply: (r, value) => (r.location = value),
  },
  {
    names: [
      "here",
      "cwd",
      "pwd",
      "current-dir",
      "current-directory",
      "current-folder",
    ],
    apply: (r) => (r.here = true),
  },
];

const shortOptions = new Map();
const longOptions = new Map();
for (const option of optionTable) {
  for (const letter of option.short ?? []) {
    register(shortOptions, letter, option);
  }
  for (const name of option.names) {
    register(longOptions, optionKey(name), option);
  }
}
const optionSpellings = optionTable.flatMap((option) => option.names);

// Words that work without dashes: `record mic`, `record window Safari`.
const words = new Set(
  [
    "mic",
    ...microphoneNames,
    ...systemNames,
    ...audioNames,
    "both",
    "video",
    ...screenNames,
    ...windowNames,
    ...regionNames,
    ...cameraNames,
    "silent",
    "muted",
    "for",
    "in",
    "here",
    "help",
    "version",
    ...Object.values(commandNames).flat(),
  ].map(optionKey),
);

function register(map, key, option) {
  if (map.has(key)) {
    throw new Error(`Two options are both spelled "${key}".`);
  }
  map.set(key, option);
}

// Case, dashes, underscores, and dots never matter: --audio-only, --audioOnly,
// and --AUDIO_ONLY are one option.
function optionKey(name) {
  return name.toLowerCase().replace(/[-_.]/g, "");
}

/**
 * Parses the command line into the settings a recording needs. Arguments only
 * add to a request; what to record is decided from the whole of it at the end,
 * so order and repetition do not matter and later values replace earlier ones.
 */
export function parseArgs(
  argv,
  info,
  { cwd = process.cwd(), home = os.homedir() } = {},
) {
  const request = createRequest();
  const usage = `Run ${info.name} --help for usage.`;
  let previous = null;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const next = argv[index + 1];

    // `npm start -- --internal` style separators can reach us unstripped.
    if (token === "--") {
      continue;
    }

    if (!isFlag(token)) {
      const phrase = wordOption(token, next);
      if (phrase) {
        index += phrase.length - 1;
        const used = applyOption(request, phrase.option, {
          flag: phrase.flag,
          inline: null,
          rest: argv.slice(index + 1),
          word: true,
        });
        index += used;
        previous = used ? { flag: phrase.flag, value: argv[index] } : null;
        continue;
      }
      if (isDurationWithUnit(token) || continuesDuration(token, next)) {
        const { value, used } = takeDuration(token, argv.slice(index + 1));
        request.lengths.push(parseDuration(value, "--for"));
        index += used;
      } else if (
        request.positionalOutput === null &&
        (looksLikeOutput(token) || token.includes("/"))
      ) {
        request.positionalOutput = token;
      } else {
        throw new Error(unexpectedArgument(token, previous, usage));
      }
      previous = null;
      continue;
    }

    const { flag, inline } = splitFlag(token);
    const group = shortGroup(flag);
    if (group && inline === null) {
      argv = [...argv.slice(0, index + 1), ...group, ...argv.slice(index + 1)];
      continue;
    }

    const fps = /^--?(\d+)fps$/i.exec(flag);
    if (fps) {
      request.fps = parseFps(fps[1], flag);
      continue;
    }

    const option = findOption(flag);
    if (!option) {
      const guess = closest(optionKey(flag), optionSpellings);
      throw new Error(
        `Unknown option "${flag}".${guess ? ` Did you mean --${guess}?` : ""} ${usage}`,
      );
    }
    const used = applyOption(request, option, {
      flag,
      inline,
      rest: argv.slice(index + 1),
    });
    index += used;
    previous = used ? { flag, value: argv[index] } : null;
  }

  return resolveRequest(request, { cwd, home });
}

function createRequest() {
  return {
    command: null,
    help: false,
    version: false,

    // Each maps a thing to the flag that asked for it, for error messages.
    only: new Map(), // the strict --only-... flags
    named: new Map(), // audio sources asked for by name
    dropped: new Map(), // audio sources turned off
    added: new Set(), // audio sources to include besides the others
    both: null,
    audio: null,
    audioNamed: null,

    screen: null,
    displayNamed: null,
    window: null,
    regionNamed: null,
    camera: null,
    cameraWord: null,
    noScreen: null,
    noVideo: null,
    noCamera: null,

    separateAudioTracks: false,
    microphoneName: null,
    cursor: true,
    display: 1,
    fps: 60,
    format: null,
    codec: null,
    quality: null,
    scale: null,
    videoBitrate: null,
    audioBitrate: null,
    cameraName: null,
    cameraSize: null,
    cameraPosition: null,
    windowName: null,
    region: null,
    forSeconds: null,
    inSeconds: null,
    output: null,
    fileName: null,
    here: false,
    location: null,
    positionalOutput: null,
    lengths: [], // plain lengths, such as the 30s in `record 30s`
  };
}

function setCommand(request, command) {
  // `record list mics`: the specific list wins over the general one.
  if (request.command === "devices" || request.command === null) {
    request.command = command;
  } else if (command !== "devices" && request.command !== command) {
    throw new Error(`Choose either ${request.command} or ${command}.`);
  }
}

function add(request, source) {
  request.dropped.delete(source);
  request.added.add(source);
}

function drop(request, source, flag) {
  request.added.delete(source);
  request.dropped.set(source, flag);
}

/** Reads "mic", "internal,mic", "both", or "none"; null when it is neither. */
function audioSources(value) {
  const sources = new Set();
  for (const part of value.split(/[,+&]/)) {
    const key = optionKey(part.trim());
    if (["mic", ...microphoneNames].some((name) => optionKey(name) === key)) {
      sources.add("microphone");
    } else if (systemNames.some((name) => optionKey(name) === key)) {
      sources.add("system");
    } else if (key === "both" || key === "all") {
      sources.add("microphone").add("system");
    } else if (key !== "none" && key !== "off") {
      return null;
    }
  }
  return sources;
}

function dropAudio(request, flag) {
  drop(request, "microphone", flag);
  drop(request, "system", flag);
}

/** Applies the value of --audio. Returns false when it turned audio off. */
function nameAudioSources(request, value, flag) {
  if (value === null) {
    return true;
  }
  const sources = audioSources(value);
  if (sources === null) {
    throw new Error(
      `Option ${flag} must be "internal", "mic", "both", or "none".`,
    );
  }
  for (const source of sources) {
    request.named.set(source, flag);
  }
  if (sources.size === 0) {
    dropAudio(request, flag);
  }
  return sources.size > 0;
}

function applyOption(request, option, { flag, inline, rest, word = false }) {
  if (!option.value || (option.off && isSwitchValue(inline))) {
    if (inline !== null && !isSwitchValue(inline)) {
      throw new Error(`Option ${flag} does not take a value.`);
    }
    if (inline !== null && /^(false|off|no|0)$/i.test(inline)) {
      if (!option.off) {
        throw new Error(`Option ${flag} cannot be turned off.`);
      }
      findOption(`--${option.off}`).apply(request, null, flag);
      return 0;
    }
    option.apply(request, null, flag);
    return 0;
  }

  if (word && option.names.includes("camera")) {
    // `record camera` means the camera itself, not a face cam on the screen.
    request.cameraWord = flag;
  }

  if (inline !== null) {
    if (inline === "") {
      throw new Error(`Option ${flag} requires a value.`);
    }
    option.apply(request, inline, flag);
    return 0;
  }

  const next = rest[0];
  if (option.value === "optional") {
    const accepts = option.accepts ?? ((value) => !looksLikeOutput(value));
    const taken =
      next && !isFlag(next) && accepts(next) && (!word || isFreeText(next));
    // `record mic airpods` names the source; `--mic airpods` only picks which
    // microphone, so the word goes through --microphone.
    const target =
      word && option.names.includes("mic")
        ? findOption("--microphone")
        : option;
    target.apply(request, taken ? next : null, flag);
    return taken ? 1 : 0;
  }

  if (!next || isFlag(next)) {
    throw new Error(`Option ${flag} requires a value.`);
  }
  if (option.duration) {
    const { value, used } = takeDuration(next, rest.slice(1));
    option.apply(request, value, flag);
    return used + 1;
  }
  option.apply(request, next, flag);
  return 1;
}

function isSwitchValue(value) {
  return value !== null && /^(true|on|yes|1|false|off|no|0)$/i.test(value);
}

/** Joins a length the shell split up, such as `--for 5 minutes`. */
function takeDuration(first, rest) {
  let value = first;
  let used = 0;
  while (continuesDuration(value, rest[used])) {
    value += rest[used];
    used += 1;
  }
  return { value, used };
}

function isFlag(token) {
  // Notes, Slack, and Word turn a typed -- into an en or em dash.
  return /^[-–—]/.test(token);
}

function splitFlag(token) {
  const text = token.replace(/^[–—]+/, "--");
  const equals = text.indexOf("=");
  return equals === -1
    ? { flag: text, inline: null }
    : { flag: text.slice(0, equals), inline: text.slice(equals + 1) };
}

function findOption(flag) {
  return /^-[a-z]$/i.test(flag)
    ? shortOptions.get(flag[1])
    : longOptions.get(optionKey(flag));
}

/** `-ai` is `-a -i`, unless the letters spell an option, as in `-mic`. */
function shortGroup(flag) {
  const letters = /^-([a-z]{2,})$/i.exec(flag)?.[1];
  return letters &&
    !findOption(flag) &&
    [...letters].every((letter) => shortOptions.has(letter))
    ? [...letters].map((letter) => `-${letter}`)
    : null;
}

/** Finds the option a plain word stands for, including "audio only". */
function wordOption(token, next) {
  const key = optionKey(token);
  const nextKey = isFlag(next ?? "-") ? "" : optionKey(next);
  if (nextKey) {
    if (key === "only" || key === "just" || nextKey === "only") {
      const name = nextKey === "only" ? key : nextKey;
      const option = words.has(name) && longOptions.get(`only${name}`);
      if (option) {
        return { option, flag: `${token} ${next}`, length: 2 };
      }
    }
  }
  return words.has(key)
    ? { option: longOptions.get(key), flag: token, length: 1 }
    : null;
}

/** A media file name, or a path that starts at /, ~, or a dot. */
function looksLikeOutput(token) {
  return (
    mediaExtension(token) !== null ||
    /^(?:\.{1,2}|~)$|^(?:\.{1,2}|~)?\//.test(token)
  );
}

/** Text that can only be a value, not one of the words or forms above. */
function isFreeText(token) {
  return (
    !words.has(optionKey(token)) &&
    optionKey(token) !== "only" &&
    !looksLikeOutput(token) &&
    !isDurationWithUnit(token)
  );
}

function unexpectedArgument(token, previous, usage) {
  if (previous) {
    return `Unexpected argument "${token}". If it belongs to ${previous.flag}, quote the whole value: ${previous.flag} "${previous.value} ${token}". ${usage}`;
  }
  const guess = closest(optionKey(token), [...words]);
  return `Unexpected argument "${token}".${guess ? ` Did you mean ${guess}?` : ""} ${usage}`;
}

/** The spelling nearest to a mistyped name, or null when none is close. */
function closest(key, spellings) {
  let best = null;
  let bestDistance = Math.min(3, Math.max(1, Math.floor(key.length / 4))) + 1;
  for (const spelling of spellings) {
    const distance = editDistance(key, optionKey(spelling));
    if (distance < bestDistance) {
      best = spelling;
      bestDistance = distance;
    }
  }
  return best;
}

// Insertions, deletions, substitutions, and swapped neighbours count as one.
function editDistance(left, right) {
  const rows = [Array.from({ length: right.length + 1 }, (_, index) => index)];
  for (let i = 1; i <= left.length; i += 1) {
    rows[i] = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const same = left[i - 1] === right[j - 1];
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (same ? 0 : 1),
      );
      if (
        i > 1 &&
        j > 1 &&
        left[i - 1] === right[j - 2] &&
        left[i - 2] === right[j - 1]
      ) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[left.length][right.length];
}

function resolveRequest(request, directories) {
  const settings = {
    command: request.command,
    help: request.help,
    version: request.version,
  };
  // `record mics --help` shows help, and lists ignore recording options.
  if (request.help || request.version || request.command) {
    return settings;
  }

  const destination = resolveDestination(request, directories);
  const { mode, microphone, systemAudio, camera } = resolveSources(
    request,
    destination,
  );
  const audioOnly = mode === "audio";

  if (request.windowName !== null && request.region !== null) {
    throw new Error("Choose either --window or --region.");
  }
  if (request.separateAudioTracks) {
    checkSeparateTracks(
      { mode, microphone, systemAudio },
      path.extname(destination.output ?? "") ||
        `.${mediaExtension(request.fileName) ?? request.format ?? "mov"}`,
    );
  }

  const resolved = {
    ...settings,
    ...destination,
    microphone,
    // The helper records a camera-only movie without sound unless it is told
    // which microphone to use.
    microphoneName:
      request.microphoneName ?? (mode === "camera" ? "built-in" : null),
    systemAudio,
    cursor: request.cursor,
    display: request.display,
    fps: request.fps,
    format: ["mp4", "mov"].includes(request.format) ? request.format : "mp4",
    onlyMic: audioOnly && !systemAudio,
    onlySystemAudio: audioOnly && !microphone,
    onlyAudio: audioOnly && microphone && systemAudio,
    separateAudioTracks: request.separateAudioTracks,
    onlyCamera: mode === "camera",
    camera,
    cameraName: request.cameraName,
    cameraSize: request.cameraSize,
    cameraPosition: request.cameraPosition,
    windowName: request.windowName,
    region: request.region,
    forSeconds: resolveLength(request),
    inSeconds: request.inSeconds,
    hevc: request.codec === "hevc",
    codec: request.codec,
    quality: request.quality,
    scale: request.scale,
    videoBitrate: request.videoBitrate,
    audioBitrate: request.audioBitrate,
  };

  const outputFormat = mediaExtension(destination.output ?? request.fileName);
  if (audioOnly) {
    resolved.extension = audioExtension(request, resolved, outputFormat);
  } else {
    // An exact .mov path decides the container as much as --format mov does.
    if (outputFormat) {
      resolved.format = outputFormat;
    }
    resolved.extension = `.${resolved.format}`;
  }
  return resolved;
}

function resolveLength({ forSeconds, lengths }) {
  const all = forSeconds === null ? lengths : [forSeconds, ...lengths];
  if (new Set(all).size > 1) {
    throw new Error(
      "Choose one recording length. Write a combined length as one word, such as 1m30s.",
    );
  }
  return all[0] ?? null;
}

/** Works out what to record from everything the request asked for. */
function resolveSources(request, destination) {
  const { only, named, dropped, added } = request;
  checkOnlyFlags(only);

  for (const [source, flag] of named) {
    if (dropped.has(source)) {
      throw new Error(
        `The ${flag} option cannot be combined with ${dropped.get(source)}.`,
      );
    }
  }

  const { mode, reason } = resolveMode(request, destination);

  let sources;
  if (request.both) {
    sources = new Set(["microphone", "system"]);
  } else if (named.size > 0) {
    sources = new Set(named.keys());
  } else if (
    !request.audio &&
    (only.has("camera") || only.has("screen") || only.has("video"))
  ) {
    sources = new Set();
  } else if (mode === "camera") {
    sources = new Set(["microphone"]);
  } else {
    sources = new Set(["microphone", "system"]);
  }
  for (const source of added) {
    sources.add(source);
  }
  for (const source of dropped.keys()) {
    sources.delete(source);
  }

  if (mode === "audio" && sources.size === 0) {
    throw new Error(
      `Nothing is left to record: ${reason} leaves out the picture and ${[...new Set(dropped.values())].join(" and ")} leaves out the sound.`,
    );
  }
  if (mode === "camera" && sources.has("system")) {
    throw new Error(
      "A camera-only recording can include the microphone but not internal audio. To record both, add the camera to a screen recording with --screen --camera.",
    );
  }

  // Placing or sizing the face cam implies wanting one.
  const placesCamera =
    (request.cameraSize !== null || request.cameraPosition !== null) &&
    !request.noCamera;
  return {
    mode,
    microphone: sources.has("microphone"),
    systemAudio: sources.has("system"),
    camera:
      mode === "camera" ||
      request.camera !== null ||
      (mode === "screen" && placesCamera),
  };
}

// What each strict flag still allows. Flags that share something narrow each
// other (--audio-only --internal-only); flags that share nothing contradict.
const allowedByOnly = {
  audio: ["microphone", "system"],
  microphone: ["microphone"],
  system: ["system"],
  video: ["screen", "camera"],
  screen: ["screen"],
  camera: ["camera"],
};

function checkOnlyFlags(only) {
  const kinds = [...only.keys()];
  const shared = kinds
    .map((kind) => allowedByOnly[kind])
    .reduce(
      (left, right) => left.filter((item) => right.includes(item)),
      ["microphone", "system", "screen", "camera"],
    );
  if (shared.length > 0) {
    return;
  }
  const hint =
    only.has("microphone") && only.has("system")
      ? " To record internal audio and the microphone together, use --both."
      : "";
  throw new Error(
    `Choose only one of ${[...only.values()].join(", ")}.${hint}`,
  );
}

/**
 * Decides between a "screen", "camera", and "audio" recording, and says which
 * flag decided it. Naming only sounds records only those; naming any part of
 * the picture as well records both.
 */
function resolveMode(request, destination) {
  const { only, named } = request;
  const area = request.window ?? request.regionNamed;
  const screen = request.screen ?? only.get("screen");
  if (request.noScreen && screen) {
    throw new Error(`Choose either ${screen} or ${request.noScreen}.`);
  }
  const picture = area ?? screen ?? only.get("video");
  const audioOnlyFlag = only.get("audio") ?? request.noVideo;
  const audioFile =
    destination.audioFile ??
    (isAudioFormat(request.format) ? `.${request.format}` : null);

  let mode;
  let reason;
  if (
    only.has("camera") ||
    (request.camera !== null &&
      !picture &&
      !request.displayNamed &&
      (request.noScreen || request.cameraWord))
  ) {
    [mode, reason] = ["camera", only.get("camera")];
  } else if (audioOnlyFlag) {
    [mode, reason] = ["audio", audioOnlyFlag];
  } else if (picture) {
    mode = "screen";
  } else if (only.has("microphone") || only.has("system")) {
    [mode, reason] = ["audio", only.get("microphone") ?? only.get("system")];
  } else if (request.camera !== null) {
    mode = "screen";
  } else if (request.noScreen || audioFile) {
    [mode, reason] = ["audio", request.noScreen ?? audioFile];
  } else if (request.displayNamed) {
    mode = "screen";
  } else if (named.size > 0 || request.both || request.audioNamed) {
    [mode, reason] = ["audio", [...named.values()][0] ?? request.audioNamed];
  } else {
    mode = "screen";
  }

  if (mode === "camera" && (area || screen)) {
    throw new Error(
      `A camera-only recording cannot be combined with ${area ?? screen}. Use --camera instead to add a face cam to it.`,
    );
  }
  if (mode === "audio" && request.camera !== null) {
    throw new Error(
      `An audio-only recording (${reason}) cannot be combined with ${request.camera}. Use --only-camera --mic for the camera with sound, or --screen --camera for a face cam over the screen.`,
    );
  }
  if (mode === "audio" && picture) {
    throw new Error(
      `An audio-only recording (${reason}) cannot be combined with ${picture}. Choose one of them.`,
    );
  }
  if (mode !== "audio" && audioFile) {
    throw new Error(
      `Only sound can be saved as ${audioFile}. Use .mp4 or .mov for a recording with a picture.`,
    );
  }
  return { mode, reason };
}

function checkSeparateTracks({ mode, microphone, systemAudio }, extension) {
  if (mode === "camera") {
    throw new Error(
      "The --separate-audio-tracks option cannot be combined with --only-camera.",
    );
  }
  if (!microphone || !systemAudio) {
    throw new Error(
      "The --separate-audio-tracks option requires both microphone and system audio.",
    );
  }
  const allowed =
    mode === "audio" ? [".mov", ".mp4", ".m4a"] : [".mov", ".mp4"];
  if (!allowed.includes(extension.toLowerCase())) {
    throw new Error(
      `The --separate-audio-tracks output must use ${allowed.join(", ")}, or have no extension.`,
    );
  }
}

/** The extension for an audio-only file, checking the helper can write it. */
function audioExtension(request, settings, outputFormat) {
  if (settings.separateAudioTracks) {
    return `.${request.format ?? "mov"}`;
  }
  const requested =
    outputFormat ?? (isAudioFormat(request.format) ? request.format : "mp3");
  const single = settings.onlyMic
    ? ["mp3", "m4a", "wav", "aiff", "aif", "caf", "mp4", "mov"]
    : ["mp3", "m4a", "mp4", "mov"];
  if (settings.onlyAudio && requested !== "mp3") {
    throw new Error(
      `Internal audio and the microphone are mixed into an .mp3 file, not .${requested}. Use .mp3, record one of them with --internal or --only-mic, or add --separate-audio-tracks for .mov, .mp4, or .m4a. To record the screen too, add --screen.`,
    );
  }
  if (!single.includes(requested)) {
    throw new Error(
      `Internal audio can be saved as .mp3 or .m4a, not .${requested}.`,
    );
  }
  return `.${requested}`;
}

/**
 * Combines -o, --name, --location, --here, and a plain path argument. They
 * only conflict when they point at different places.
 */
function resolveDestination(request, { cwd, home }) {
  const resolvePath = (value, base = cwd) => resolveUserPath(value, base, home);
  let { location } = request;
  let output = request.output ?? request.positionalOutput;
  const conflict = () =>
    new Error("Choose only one of --output, --location, or --here.");

  if (
    request.output !== null &&
    request.positionalOutput !== null &&
    resolvePath(request.output) !== resolvePath(request.positionalOutput)
  ) {
    throw new Error(
      `Choose one output path: "${request.output}" or "${request.positionalOutput}".`,
    );
  }
  // `--location talk.mp3` is an output path in all but name.
  if (location !== null && mediaExtension(location) && output === null) {
    [output, location] = [location, null];
  }

  let directory = location === null ? null : resolvePath(location);
  if (request.here) {
    if (directory !== null && directory !== path.resolve(cwd)) {
      throw conflict();
    }
    directory = path.resolve(cwd);
  }
  if (output !== null) {
    const target = resolvePath(output, directory ?? cwd);
    if (
      directory !== null &&
      !`${target}${path.sep}`.startsWith(path.join(directory, path.sep))
    ) {
      throw conflict();
    }
    // Resolving drops a trailing slash, which says the path is a directory.
    output = output.endsWith("/") ? `${target}/` : target;
  }
  if (request.fileName !== null && mediaExtension(output)) {
    throw new Error("Choose either --output or --name.");
  }

  const audioFile = [output, request.fileName]
    .map(mediaExtension)
    .find(isAudioFormat);
  return {
    output,
    fileName: request.fileName,
    directory: directory ?? path.join(home, "Downloads"),
    audioFile: audioFile ? `.${audioFile}` : null,
  };
}

/** Resolves a path as a shell would, including ~ when the shell left it. */
export function resolveUserPath(
  value,
  base = process.cwd(),
  home = os.homedir(),
) {
  if (value === "~") {
    return home;
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.resolve(home, value.slice(2));
  }
  return path.resolve(base, value);
}
