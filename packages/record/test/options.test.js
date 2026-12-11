import assert from "node:assert/strict";
import test from "node:test";

import { parseArgs } from "../src/options.js";

const info = { name: "@nocdn/record" };
const cwd = "/work";
const home = "/home/me";

const parse = (args) => parseArgs(args, info, { cwd, home });

/** Splits on spaces; "quoted text" stays together, as in a shell. */
function split(line) {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(
    ([, quoted, bare]) => quoted ?? bare,
  );
}

/** Says what a command line records, such as "screen + mic + internal". */
function recorded(line) {
  const args = parse(split(line));
  const audioOnly = args.onlyMic || args.onlySystemAudio || args.onlyAudio;
  const parts = [];
  if (!audioOnly && !args.onlyCamera) {
    parts.push(
      args.windowName ? "window" : args.region !== null ? "region" : "screen",
    );
  }
  if (args.camera) {
    parts.push("camera");
  }
  if (args.microphone) {
    parts.push("mic");
  }
  if (args.systemAudio) {
    parts.push("internal");
  }
  return parts.join(" + ");
}

function checkRecorded(cases) {
  for (const [expected, lines] of Object.entries(cases)) {
    for (const line of lines) {
      assert.equal(recorded(line), expected, `record ${line}`);
    }
  }
}

test("--audio-only narrows to the source named with it, in any order", () => {
  checkRecorded({
    internal: [
      "--audio-only --internal",
      "--audio-only --internal-only",
      "--internal-only --audio-only",
      "--only-audio --only-system-audio",
      "--audio-only --no-mic",
      "--no-video --internal",
      "--audio-only internal",
      "--audio internal",
      "--audio=system",
      "-a -i",
      "-ai",
    ],
    mic: [
      "--audio-only --only-mic",
      "--mic-only --audio-only",
      "--audio-only --microphone",
      "--audio-only --mic",
      "--audio-only --no-system-audio",
      "--audio-only --no-internal",
      "--audio mic",
      "-am",
    ],
    "mic + internal": [
      "--audio-only",
      "--audio",
      "--no-video",
      "--no-screen",
      "--both",
      "--audio-only --both",
      "--audio-only --internal --mic",
      "--audio-only --mic airpods",
      "--internal --microphone",
      "--internal --mic airpods",
      "--internal-only --mic",
      "--only-mic --internal",
      "--audio internal,mic",
    ],
  });
});

test("flags that mean the same thing collapse into one", () => {
  checkRecorded({
    internal: [
      "--internal --internal",
      "--internal --internal-only --system-audio --only-system-audio",
      "--internal --no-mic --no-video --audio-only",
    ],
    mic: ["--only-mic --mic-only --microphone --no-system-audio --mic airpods"],
    "mic + internal": ["--both --audio-only --only-audio --no-video --both"],
    screen: ["--no-audio --mute --no-mic --no-system-audio --video-only"],
    camera: ["--only-camera --camera-only --camera --no-audio"],
  });
  assert.equal(parse(["--hevc", "--h265", "--codec", "hevc"]).codec, "hevc");
  assert.equal(parse(["--for", "90s", "--duration", "1m30s"]).forSeconds, 90);
  assert.equal(parse(["30s", "--for", "30"]).forSeconds, 30);
  assert.equal(
    parse(["--here", "--location", ".", "--here"]).directory,
    "/work",
  );
});

test("naming part of the picture keeps it, with only the named sounds", () => {
  checkRecorded({
    "screen + mic + internal": [
      "",
      "--screen",
      "--video",
      "--mic airpods",
      "--with-mic",
      "--screen --both",
      "--video --audio",
      "--display 2",
    ],
    "screen + internal": [
      "--screen --internal",
      "--no-mic",
      "--screen --internal-only",
      "--display 2 --internal",
      "--video-only --internal",
    ],
    "screen + mic": [
      "--screen --mic",
      "--no-system-audio",
      "--screen-only --voice",
    ],
    screen: [
      "--video-only",
      "--only-screen",
      "--screen-only",
      "--no-audio",
      "--without-sound",
      "--silent",
      "--muted",
    ],
    "window + internal": [
      "--window Safari --internal",
      "--app Safari --internal-only",
      "-w Safari -i",
      "--window Safari --no-mic",
      "--no-screen --window Safari --internal",
    ],
    "window + mic": ["--window Safari --only-mic"],
    "window + mic + internal": ["--window Safari", "--window Safari --both"],
    "region + mic": ["--region --mic", "--area 0,0,10,10 --mic-only"],
    "screen + camera + mic + internal": [
      "--camera",
      "--webcam",
      "--camera-size 0.3",
      "--camera-position br",
    ],
    "screen + camera + mic": ["--camera --mic", "--camera --no-internal"],
    "screen + camera": ["--camera --video-only"],
  });
});

test("--only-mic and --only-system-audio still ignore --display", () => {
  assert.equal(recorded("--only-mic --display 2"), "mic");
  assert.equal(recorded("--only-system-audio --display 2"), "internal");
  assert.equal(recorded("--audio-only --display 2"), "mic + internal");
});

test("a camera-only recording can include the microphone", () => {
  checkRecorded({
    camera: [
      "--only-camera",
      "--camera-only --no-mic",
      "--video-only --camera-only",
      "only camera",
    ],
    "camera + mic": [
      "--only-camera --mic",
      "--camera-only --mic airpods",
      "--camera-only --with-audio",
      "--camera --no-screen",
      "camera",
    ],
  });
  assert.equal(
    parse(["--only-camera", "--mic"]).microphoneName,
    "built-in",
    "the helper only adds the microphone when it is named",
  );
  assert.throws(
    () => parse(["--only-camera", "--internal"]),
    /can include the microphone but not internal audio/,
  );
});

test("plain words work like their flags", () => {
  checkRecorded({
    mic: ["mic", "microphone", "mic only", "only mic", "mic airpods"],
    internal: ["internal", "internal audio", "system audio", "audio internal"],
    "mic + internal": ["audio", "both", "audio only", "just audio"],
    screen: ["screen only", "only screen"],
    "screen + mic": ["screen mic"],
    "screen + mic + internal": ["screen", "video"],
    "window + mic + internal": ["window Safari"],
    "window + mic": ["app Safari mic"],
    "screen + camera + mic": ["screen camera mic"],
  });
  assert.equal(parse(["mic", "airpods"]).microphoneName, "airpods");
  assert.equal(parse(["screen", "2"]).display, 2);
  assert.equal(parse(["mic", "30s"]).forSeconds, 30);
  assert.equal(parse(["mic", "for", "5", "minutes"]).forSeconds, 300);
  assert.equal(parse(["help"]).help, true);
  assert.equal(parse(["version"]).version, true);
});

test("lists and permissions have several names", () => {
  for (const [command, spellings] of Object.entries({
    mics: ["mics", "--mics", "--list-mics", "--list-microphones", "list mics"],
    cameras: ["cameras", "--list-cameras", "webcams", "list cameras"],
    windows: ["windows", "apps", "--list-windows", "list-windows"],
    displays: ["displays", "screens", "monitors", "--list-displays"],
    devices: ["devices", "list", "--list-devices"],
    permissions: ["permissions", "perms", "--permissions"],
  })) {
    for (const line of spellings) {
      assert.equal(parse(split(line)).command, command, line);
    }
  }
  assert.equal(parse(["mics", "--help"]).help, true);
  assert.throws(() => parse(["mics", "windows"]), /either mics or windows/);
});

test("case, separators, dashes, and = do not matter", () => {
  for (const flag of [
    "--audioOnly",
    "--AUDIO-ONLY",
    "--audio_only",
    "--audioonly",
    "-audio-only",
    "—audio-only",
    "–audio-only",
    "--just-audio",
    "--sound-only",
  ]) {
    assert.equal(recorded(flag), "mic + internal", flag);
  }
  assert.equal(parse(["--for=30s"]).forSeconds, 30);
  assert.equal(parse(["-t=30s"]).forSeconds, 30);
  assert.equal(parse(["--mic=airpods"]).microphoneName, "airpods");
  assert.equal(recorded("--mic=off"), "screen + internal");
  assert.equal(recorded("--mic none"), "screen + internal");
  assert.equal(recorded("--audio=off"), "screen");
  assert.equal(recorded("--audio none"), "screen");
  assert.equal(recorded("--internal=true"), "internal");
  assert.equal(parse(["--cursor=false"]).cursor, false);
  assert.equal(recorded("-- --internal"), "internal");
});

test("the last of two different values wins", () => {
  assert.equal(parse(["--fps", "30", "--framerate", "24"]).fps, 24);
  assert.equal(parse(["--hevc", "--h264"]).codec, "h264");
  assert.equal(recorded("--no-mic --mic airpods"), "screen + mic + internal");
  assert.equal(recorded("--mic airpods --no-mic"), "screen + internal");
  assert.equal(parse(["--no-cursor", "--show-cursor"]).cursor, true);
});

test("values are read the way people write them", () => {
  const value = (key, ...args) => parse(args)[key];

  for (const [seconds, ...lines] of [
    [30, "--for 30", "--for 30s", "--for 30sec", "-t 30", "--for 30 seconds"],
    [90, "--for 1m30s", "--for 1:30", '--for "1m 30s"', "--for 1m 30s"],
    [300, "--for 5min", "--for 5 minutes", "--duration 5m", "--length 300"],
    [3600, "--for 1h", "--for 1 hour", "--for 1:00:00", "--time 60m"],
  ]) {
    for (const line of lines) {
      assert.equal(parse(split(line)).forSeconds, seconds, line);
    }
  }
  assert.equal(value("inSeconds", "--countdown", "3"), 3);
  assert.equal(value("inSeconds", "--delay", "5s"), 5);

  for (const [position, ...spellings] of [
    ["bottom-right", "br", "right-bottom", "Bottom Right", "lower_right"],
    ["top-left", "tl", "upperleft", "left-top", "lt"],
  ]) {
    for (const spelling of spellings) {
      assert.equal(
        value("cameraPosition", "--camera-position", spelling),
        position,
      );
    }
  }

  assert.equal(value("scale", "--scale", "50%"), 0.5);
  assert.equal(value("scale", "--scale", "50"), 0.5);
  assert.equal(value("scale", "--scale", "1"), 1);
  assert.equal(value("cameraSize", "--camera-size", "25%"), 0.25);
  assert.equal(value("fps", "--fps", "30fps"), 30);
  assert.equal(value("fps", "--30fps"), 30);
  assert.equal(value("codec", "--codec", "H.265"), "hevc");
  assert.equal(value("codec", "--codec", "avc"), "h264");
  assert.equal(value("quality", "--quality", "best"), "high");
  assert.equal(value("quality", "--quality", "medium"), null);
  assert.equal(value("quality", "--hq"), "high");
  assert.equal(value("videoBitrate", "--bitrate", "8 Mbps"), 8_000_000);
  assert.equal(value("audioBitrate", "--audio-bitrate", "192k"), 192_000);
  assert.equal(value("display", "--display", "main"), 1);
  assert.equal(value("display", "--monitor", "2"), 2);
  assert.deepEqual(value("region", "--region", "10, 20, 300x200"), {
    x: 10,
    y: 20,
    width: 300,
    height: 200,
  });
});

test("invalid values name the flag and what it takes", () => {
  for (const [line, message] of [
    ["--for 0", /--for must be greater than 0/],
    ["--for soon", /--for must look like/],
    ["--for", /--for requires a value/],
    ["--for= ", /--for requires a value/],
    ["--fps 0", /--fps must be greater than 0/],
    ["--scale 101", /percent up to 100/],
    ["--display 0", /--display must be a positive integer/],
    ["--display two", /--display must be a positive integer/],
    ["--region 1,2", /x,y,w,h/],
    ["--camera-position middle", /"bottom-right"/],
    ["--format webm", /"mp4" or "mov" for video/],
    ["--codec av1", /"h264" or "hevc"/],
    ["--video-bitrate fast", /bitrate such as 8m/],
    ["--audio=loud", /"internal", "mic", "both", or "none"/],
    ["--internal=loud", /--internal does not take a value/],
  ]) {
    assert.throws(() => parse(split(line)), message, line);
  }
});

test("only real contradictions are refused", () => {
  for (const [line, message] of [
    ["--only-mic --internal-only", /Choose only one of .*use --both/],
    ["--audio-only --video-only", /Choose only one of/],
    ["--camera-only --only-mic", /Choose only one of/],
    ["--screen-only --camera-only", /Choose only one of/],
    ["--only-mic --no-mic", /--only-mic option cannot .* --no-mic/],
    ["--internal --mute", /--internal option cannot .* --mute/],
    ["--audio-only --no-audio", /Nothing is left to record/],
    ["--no-screen --muted", /Nothing is left to record/],
    ["--audio-only --window Safari", /cannot be combined with --window/],
    ["--only-mic --camera", /cannot be combined with --camera/],
    ["--camera-only --region", /cannot be combined with --region/],
    ["--screen --no-screen", /either --screen or --no-screen/],
    ["--window Safari --region", /either --window or --region/],
    ["30s --for 1m", /Choose one recording length/],
    ["--separate-audio --internal", /requires both/],
    ["--separate-audio talk.mp3", /must use \.mov, \.mp4, \.m4a/],
    ["--separate-audio --mp3", /must use \.mov, \.mp4, \.m4a/],
  ]) {
    assert.throws(() => parse(split(line)), message, line);
  }
});

test("mistakes get a suggestion", () => {
  for (const [line, message] of [
    ["--intrenal", /Unknown option "--intrenal"\. Did you mean --internal\?/],
    ["--audoi-only", /Did you mean --audio-only\?/],
    ["--no-mci", /Did you mean --no-mic\?/],
    ["--zzzzzz", /Unknown option "--zzzzzz"\. Run @nocdn\/record --help/],
    ["permisions", /Did you mean permissions\?/],
    ["--window Google Chrome", /--window "Google Chrome"/],
    ["window Google Chrome", /window "Google Chrome"/],
  ]) {
    assert.throws(() => parse(split(line)), message, line);
  }
});

test("the file name decides between sound and video", () => {
  checkRecorded({
    "mic + internal": [
      "talk.mp3",
      "-o talk.mp3",
      "--format mp3",
      "--mp3",
      "--name talk.mp3",
      "--separate-audio-tracks -o talk.m4a",
    ],
    mic: ["mic talk.wav", "--only-mic --format m4a"],
    internal: ["--internal -o talk.m4a"],
    "screen + mic + internal": ["demo.mov", "-o demo.mp4"],
  });
  const extension = (line) => parse(split(line)).extension;
  assert.equal(extension(""), ".mp4");
  assert.equal(extension("--mov"), ".mov");
  assert.equal(extension("-o demo.mov"), ".mov");
  assert.equal(parse(["-o", "demo.mov"]).format, "mov");
  assert.equal(extension("--only-mic"), ".mp3");
  assert.equal(extension("--only-mic --wav"), ".wav");
  assert.equal(extension("--internal --format mov"), ".mp3");
  assert.equal(extension("--both --separate-tracks"), ".mov");
  assert.equal(extension("--both --separate-tracks --format m4a"), ".m4a");

  assert.throws(
    () => parse(split("--window Safari -o talk.mp3")),
    /Only sound can be saved as \.mp3/,
  );
  assert.throws(
    () => parse(split("--both -o talk.m4a")),
    /mixed into an \.mp3 file, not \.m4a/,
  );
  assert.throws(
    () => parse(split("--internal --wav")),
    /saved as \.mp3 or \.m4a, not \.wav/,
  );
});

test("destinations combine unless they point at different places", () => {
  const target = (line) => {
    const { output, directory, fileName } = parse(split(line));
    return { output, directory, fileName };
  };
  const downloads = "/home/me/Downloads";

  for (const [line, expected] of [
    ["", { directory: downloads }],
    ["--here", { directory: "/work" }],
    ["--dir ~/Pictures/", { directory: "/home/me/Pictures" }],
    ["-o demo.mp4", { output: "/work/demo.mp4" }],
    ["demo.mp4", { output: "/work/demo.mp4" }],
    ["-o demo.mp4 ./demo.mp4", { output: "/work/demo.mp4" }],
    ["-o ~/Desktop/", { output: "/home/me/Desktop/" }],
    ["--location demo.mp4", { output: "/work/demo.mp4" }],
    ["--name standup", { fileName: "standup" }],
    ["--here -o demo.mp4", { output: "/work/demo.mp4", directory: "/work" }],
    [
      "--location ~/Desktop -o demo.mp4",
      { output: "/home/me/Desktop/demo.mp4", directory: "/home/me/Desktop" },
    ],
  ]) {
    assert.deepEqual(
      target(line),
      { output: null, directory: downloads, fileName: null, ...expected },
      line,
    );
  }

  for (const line of [
    "--here --location /elsewhere",
    "--here -o /elsewhere/demo.mp4",
    "--location /a -o ../b/demo.mp4",
  ]) {
    assert.throws(
      () => parse(split(line)),
      /Choose only one of --output, --location, or --here/,
      line,
    );
  }
  assert.throws(() => parse(["a.mp4", "-o", "b.mp4"]), /Choose one output/);
});
