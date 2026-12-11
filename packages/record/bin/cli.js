#!/usr/bin/env node

import { access, mkdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface, emitKeypressEvents } from "node:readline";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import { createFinalizeStatus } from "../src/finalize-status.js";
import { chooseMicrophone, CliError } from "../src/microphones.js";
import { parseArgs, resolveUserPath } from "../src/options.js";
import { mediaExtension } from "../src/values.js";

const execFileAsync = promisify(execFile);

const packageInfo = await readPackageInfo();

try {
  const args = parseArgs(process.argv.slice(2), packageInfo);

  if (args.help) {
    process.stdout.write(helpText(packageInfo));
  } else if (args.version) {
    process.stdout.write(`${packageInfo.version}\n`);
  } else if (args.command === "permissions") {
    await reportPermissions();
  } else if (args.command === "mics") {
    await runNativeList(["--list-mics"], "No microphones were found.");
  } else if (args.command === "windows") {
    await runNativeList(["--list-windows"], "No windows were found.");
  } else if (args.command === "cameras") {
    await runNativeList(["--list-cameras"], "No cameras were found.");
  } else if (args.command === "displays") {
    await runNativeList(["--list-displays"], "No displays were found.");
  } else if (args.command === "devices") {
    process.stdout.write("Microphones:\n");
    await runNativeList(["--list-mics"], null);
    process.stdout.write("\nCameras:\n");
    await runNativeList(["--list-cameras"], null);
  } else {
    await record(args);
  }
} catch (error) {
  const exitCode = error instanceof CliError ? error.exitCode : 1;
  process.stderr.write(
    exitCode === 130 ? `${error.message}\n` : `Error: ${error.message}\n`,
  );
  process.exitCode = exitCode;
}

async function record(args) {
  assertMacOS();
  const previousTitle = process.title;
  setTerminalTabTitle(recordingTabTitle(args));

  try {
    await runRecording(args);
  } finally {
    restoreTerminalTabTitle(previousTitle);
  }
}

async function runRecording(args) {
  const executable = await nativeExecutable();
  await resolveMicrophone(args, executable);
  const outputPath = await resolveOutputPath(args);
  await prepareOutputPath(outputPath);
  const nativeArgs = nativeRecordingArgs(args, outputPath);
  const stagesMP3 =
    (args.onlyAudio && !args.separateAudioTracks) ||
    ((args.onlyMic || args.onlySystemAudio) &&
      path.extname(outputPath).toLowerCase() === ".mp3");

  const child = spawn(executable, nativeArgs, {
    detached: true,
    stdio: ["pipe", "pipe", "inherit"],
  });

  let stopping = false;
  let discarding = false;
  let finished = false;
  let sawSavedEvent = false;
  let sawDiscardedEvent = false;
  let started = false;
  let lastSignalAt = 0;
  let resolveExit;
  let rejectExit;
  const liveStatus = createRecordingStatusRenderer(
    process.stdout,
    recordingSources(args),
  );
  const finalizeStatus = createFinalizeStatus(process.stdout);
  const exitPromise = new Promise((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });

  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => {
    if (!line.trim()) {
      return;
    }

    let event;
    try {
      event = JSON.parse(line);
    } catch {
      process.stderr.write(`Recorder output: ${line}\n`);
      return;
    }

    switch (event.event) {
      case "started":
        started = true;
        liveStatus.start(event);
        break;
      case "countdown":
        process.stdout.write(`Starting in ${event.remaining}…\n`);
        break;
      case "region-prompt":
        process.stdout.write(
          "Drag a rectangle on the display, then release. Esc cancels.\n",
        );
        break;
      case "progress":
        if (started && !stopping) {
          liveStatus.update(event);
        }
        break;
      case "finalizing":
        stopping = true;
        liveStatus.stop();
        finalizeStatus.start();
        break;
      case "finalize-progress":
        finalizeStatus.update(event.percent);
        break;
      case "discarding":
        stopping = true;
        discarding = true;
        liveStatus.stop();
        process.stdout.write("\nDiscarding recording…\n");
        break;
      case "saved":
        sawSavedEvent = true;
        finished = true;
        liveStatus.stop();
        finalizeStatus.end();
        process.stdout.write(`Saved: ${event.path}\n`);
        break;
      case "discarded":
        sawDiscardedEvent = true;
        finished = true;
        liveStatus.stop();
        finalizeStatus.end();
        process.stdout.write("Discarded.\n");
        break;
      case "permission-required":
        finalizeStatus.end();
        process.stderr.write(`${event.message}\n`);
        break;
      case "error":
        finalizeStatus.end();
        process.stderr.write(`Recorder error: ${event.message}\n`);
        break;
      default:
        process.stderr.write(`Recorder event: ${line}\n`);
    }
  });

  child.on("error", (error) => {
    rejectExit(error);
  });

  child.on("close", (code, signal) => {
    output.close();

    if (sawSavedEvent || sawDiscardedEvent) {
      resolveExit();
      return;
    }

    if (signal) {
      rejectExit(new Error(`Recorder stopped by ${signal}.`));
      return;
    }

    rejectExit(
      new Error(
        code === 2
          ? "Recording permissions are required. Grant them in System Settings, then run the command again."
          : `Recorder exited with code ${code ?? "unknown"}.`,
      ),
    );
  });

  let forceQuitArmed = false;

  const stop = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    liveStatus.stop();
    child.stdin.write('{"command":"stop"}\n');
  };

  const discard = () => {
    if (stopping || finished) {
      return;
    }
    discarding = true;
    stopping = true;
    liveStatus.stop();
    child.stdin.write('{"command":"discard"}\n');
  };

  const handleSignal = () => {
    const now = Date.now();
    if (now - lastSignalAt < 500) {
      return;
    }
    lastSignalAt = now;
    if (!stopping) {
      stop();
      return;
    }
    if (!forceQuitArmed) {
      forceQuitArmed = true;
      finalizeStatus.interrupt(() =>
        process.stderr.write("Press Ctrl+C again to force quit.\n"),
      );
      return;
    }
    child.kill("SIGKILL");
  };
  const handleStdinEnd = () => {
    if (stopping || finished) {
      return;
    }
    discard();
  };
  const handleStdinKeypress = (_input, key = {}) => {
    // Raw mode turns Ctrl+C into a key, so handle it before the stopping
    // check: a second press while finalizing must still reach force quit.
    if (key.ctrl && key.name === "c") {
      handleSignal();
      return;
    }
    if (stopping || finished) {
      return;
    }
    if (key.name === "return" || key.name === "enter") {
      stop();
      return;
    }
    if (key.name === "escape" || (key.ctrl && key.name === "d")) {
      discard();
    }
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  const stdinWasRaw = Boolean(process.stdin.isRaw);
  if (process.stdin.isTTY) {
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode?.(true);
    process.stdin.on("end", handleStdinEnd);
    process.stdin.on("keypress", handleStdinKeypress);
    process.stdin.resume();
  }

  try {
    await exitPromise;
  } finally {
    liveStatus.stop();
    finalizeStatus.end();
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    if (process.stdin.isTTY) {
      process.stdin.removeListener("end", handleStdinEnd);
      process.stdin.removeListener("keypress", handleStdinKeypress);
      process.stdin.setRawMode?.(stdinWasRaw);
      process.stdin.pause();
    }
    child.stdin.end();
    if (!stagesMP3 && (discarding || sawDiscardedEvent)) {
      await removeIfExists(outputPath);
    }
    if (!finished && !sawSavedEvent && !sawDiscardedEvent) {
      output.close();
    }
  }
}

/**
 * Turns a --mic name into the exact device ID the native helper should use,
 * matching partial and fuzzy names and asking which one when several match.
 */
async function resolveMicrophone(args, executable) {
  if (!args.microphoneName || !args.microphone) {
    return;
  }

  const device = await chooseMicrophone({
    query: args.microphoneName,
    devices: await listMicrophoneDevices(executable),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    input: process.stdin,
    output: process.stderr,
  });
  args.microphoneName = device.id;
}

async function listMicrophoneDevices(executable) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(executable, ["--list-mics", "--json"], {
      timeout: 15_000,
    }));
  } catch (error) {
    throw new Error("Could not list microphones.", { cause: error });
  }
  const line = stdout
    .split("\n")
    .find((candidate) => candidate.trimStart().startsWith("["));
  if (!line) {
    throw new Error("Could not list microphones.");
  }
  return JSON.parse(line);
}

function createRecordingStatusRenderer(stream, sources) {
  const controlsHint = [
    "Press Enter or Ctrl+C to stop and save",
    "or Ctrl+D or Esc to discard",
  ];
  const interactive = Boolean(stream.isTTY);
  let renderedLineCount = 0;
  let started = false;
  let detailLines = [];
  let statusLines = [];
  const levels = {
    system: -60,
    microphone: -60,
  };

  const recordingLine = `Recording [${sources.join(", ")}]`;

  const renderInteractive = () => {
    if (!started) {
      return;
    }

    const lines = [
      recordingLine,
      ...detailLines,
      ...statusLines,
      ...controlsHint,
    ];
    if (renderedLineCount > 0) {
      stream.write(`\x1b[${renderedLineCount}A`);
    }
    for (const line of lines) {
      stream.write(`\r\x1b[2K${line}\n`);
    }
    renderedLineCount = lines.length;
  };

  return {
    start(event) {
      detailLines = [`Output: ${event.path}`];
      for (const [label, value] of [
        ["Microphone", event.microphone],
        ["Camera", event.camera],
        ["Window", event.window],
        ["Region", event.region],
      ]) {
        if (value) {
          detailLines.push(`${label}: ${value}`);
        }
      }
      started = true;

      if (!interactive) {
        stream.write(
          `${[recordingLine, ...detailLines, ...controlsHint].join("\n")}\n`,
        );
        return;
      }

      renderInteractive();
    },

    update(event) {
      statusLines = [`Duration: ${formatDuration(event.duration)}`];
      const meters = [];
      if (Number.isFinite(event.systemLevel)) {
        levels.system = smoothedAudioLevel(levels.system, event.systemLevel);
        meters.push({ label: "System", level: levels.system });
      }
      if (Number.isFinite(event.microphoneLevel)) {
        levels.microphone = smoothedAudioLevel(
          levels.microphone,
          event.microphoneLevel,
        );
        meters.push({ label: "Mic", level: levels.microphone });
      }
      const labelWidth = Math.max(
        0,
        ...meters.map(({ label }) => `${label}:`.length),
      );
      for (const meter of meters) {
        statusLines.push(
          formatAudioMeter(meter.label, meter.level, labelWidth),
        );
      }

      if (!interactive) {
        stream.write(`\r${statusLines.join(" | ")} `);
        return;
      }

      renderInteractive();
    },

    stop() {},
  };
}

function smoothedAudioLevel(previous, next) {
  const target = Math.max(-60, Math.min(0, Number(next)));
  return target >= previous ? target : Math.max(target, previous - 4);
}

function formatAudioMeter(label, decibels, labelWidth, width = 24) {
  const level = Math.max(-60, Math.min(0, Number(decibels)));
  const steps = Math.round(((level + 60) / 60) * width * 4);
  const filled = Math.floor(steps / 4);
  const partial = ["", "░", "▒", "▓"][steps % 4];
  const meter = `${"█".repeat(filled)}${partial}${"-".repeat(width - filled - (partial ? 1 : 0))}`;
  return `${`${label}:`.padEnd(labelWidth)} [${meter}] ${String(Math.round(level)).padStart(3)} dB`;
}

/**
 * Prints one of the native helper's lists. An empty list exits with code 1 and
 * fails with emptyMessage, or is fine when emptyMessage is null.
 */
async function runNativeList(nativeArgs, emptyMessage) {
  assertMacOS();

  const executable = await nativeExecutable();
  const child = spawn(executable, nativeArgs, {
    stdio: ["ignore", "pipe", "inherit"],
  });

  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => process.stdout.write(`${line}\n`));

  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      output.close();
      if (signal) {
        reject(new Error(`List stopped by ${signal}.`));
      } else if (code === 0 || emptyMessage === null) {
        resolve();
      } else {
        reject(new Error(emptyMessage));
      }
    });
  });
}

async function reportPermissions() {
  assertMacOS();

  const executable = await nativeExecutable();
  const child = spawn(executable, ["--permissions"], {
    stdio: ["ignore", "pipe", "inherit"],
  });

  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => process.stdout.write(`${line}\n`));

  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      output.close();
      if (signal) {
        reject(new Error(`Permission check stopped by ${signal}.`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error("One or more recording permissions are not granted."));
      }
    });
  });
}

async function resolveOutputPath({ output, fileName, directory, extension }) {
  if (output !== null && fileName === null && !(await isDirectory(output))) {
    return path.extname(output) ? output : `${output}${extension}`;
  }
  // -o naming a directory saves into it, as cp and mv would.
  const name = fileName ?? timestampFilename();
  return resolveUserPath(
    mediaExtension(name) ? name : `${name}${extension}`,
    output ?? directory,
  );
}

async function isDirectory(target) {
  if (target.endsWith("/")) {
    return true;
  }
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function removeIfExists(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

async function prepareOutputPath(outputPath) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  try {
    await access(outputPath);
    throw new Error(`The output file already exists: ${outputPath}`);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

async function nativeExecutable() {
  if (process.env.RECORD_NATIVE) {
    return process.env.RECORD_NATIVE;
  }

  const executable = fileURLToPath(
    new URL(
      "../vendor/Record.app/Contents/MacOS/record-native",
      import.meta.url,
    ),
  );

  try {
    await access(executable);
  } catch {
    throw new Error(
      "The native recorder is not built. Run `npm run build` and try again.",
    );
  }

  return executable;
}

function assertMacOS() {
  if (process.platform !== "darwin") {
    throw new Error("@nocdn/record currently supports macOS only.");
  }
}

function nativeRecordingArgs(args, outputPath) {
  const nativeArgs = ["--output", outputPath];

  if (args.display !== 1) {
    nativeArgs.push("--display", String(args.display));
  } else if (args.onlySystemAudio || (!args.onlyMic && !args.onlyCamera)) {
    nativeArgs.push("--display", String(args.display));
  }

  if (args.forSeconds != null) {
    nativeArgs.push("--for", String(args.forSeconds));
  }
  if (args.inSeconds != null) {
    nativeArgs.push("--in", String(args.inSeconds));
  }

  if (args.onlyMic) {
    nativeArgs.push("--only-mic");
    if (args.microphoneName) {
      nativeArgs.push("--mic", args.microphoneName);
    }
    return nativeArgs;
  }

  if (args.onlySystemAudio) {
    nativeArgs.push("--only-system-audio");
    return nativeArgs;
  }

  if (args.onlyAudio) {
    nativeArgs.push("--only-audio");
    if (args.separateAudioTracks) {
      nativeArgs.push("--separate-audio-tracks");
    }
    if (args.microphoneName) {
      nativeArgs.push("--mic", args.microphoneName);
    }
    return nativeArgs;
  }

  if (args.onlyCamera) {
    nativeArgs.push(
      "--only-camera",
      "--fps",
      String(args.fps),
      "--format",
      args.format,
    );
    // The helper turns the microphone on for a camera movie when it is named.
    if (args.microphone) {
      nativeArgs.push("--mic", args.microphoneName);
    }
    appendCameraArgs(nativeArgs, args);
    appendQualityArgs(nativeArgs, args);
    return nativeArgs;
  }

  nativeArgs.push("--fps", String(args.fps), "--format", args.format);

  if (!args.microphone) {
    nativeArgs.push("--no-mic");
  }
  if (!args.systemAudio) {
    nativeArgs.push("--no-system-audio");
  }
  if (args.microphoneName) {
    nativeArgs.push("--mic", args.microphoneName);
  }
  if (!args.cursor) {
    nativeArgs.push("--no-cursor");
  }
  if (args.windowName) {
    nativeArgs.push("--window", args.windowName);
  }
  if (args.region === "interactive") {
    nativeArgs.push("--region", "interactive");
  } else if (args.region) {
    nativeArgs.push(
      "--region",
      `${args.region.x},${args.region.y},${args.region.width},${args.region.height}`,
    );
  }
  if (args.camera) {
    nativeArgs.push("--camera");
    appendCameraArgs(nativeArgs, args);
  }
  if (args.separateAudioTracks) {
    nativeArgs.push("--separate-audio-tracks");
  }
  appendQualityArgs(nativeArgs, args);
  return nativeArgs;
}

function appendCameraArgs(nativeArgs, args) {
  if (args.cameraName) {
    nativeArgs.push("--camera-name", args.cameraName);
  }
  if (args.cameraSize != null) {
    nativeArgs.push("--camera-size", String(args.cameraSize));
  }
  if (args.cameraPosition) {
    nativeArgs.push("--camera-position", args.cameraPosition);
  }
}

function appendQualityArgs(nativeArgs, args) {
  if (args.hevc || args.codec === "hevc") {
    nativeArgs.push("--hevc");
  }
  if (args.codec === "h264") {
    nativeArgs.push("--codec", "h264");
  }
  if (args.quality) {
    nativeArgs.push("--quality", args.quality);
  }
  if (args.scale != null) {
    nativeArgs.push("--scale", String(args.scale));
  }
  if (args.videoBitrate != null) {
    nativeArgs.push("--video-bitrate", String(args.videoBitrate));
  }
  if (args.audioBitrate != null) {
    nativeArgs.push("--audio-bitrate", String(args.audioBitrate));
  }
}

function formatDuration(seconds) {
  const totalSeconds = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainder = totalSeconds % 60;
  return [hours, minutes, remainder]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function timestampFilename(date = new Date()) {
  const parts = [
    date.getFullYear(),
    date.getMonth() + 1,
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
  ].map((value) => String(value).padStart(2, "0"));

  return `recording-${parts.slice(0, 3).join("-")}-${parts.slice(3).join("")}`;
}

async function readPackageInfo() {
  const packageJsonUrl = new URL("../package.json", import.meta.url);
  const rawPackageJson = await readFile(packageJsonUrl, "utf8");
  return JSON.parse(rawPackageJson);
}

function recordingSources(args) {
  if (args.onlyMic) {
    return ["microphone"];
  }
  if (args.onlySystemAudio) {
    return ["system audio"];
  }
  if (args.onlyAudio) {
    return ["microphone", "system audio"];
  }
  if (args.onlyCamera) {
    return args.microphone ? ["microphone", "camera"] : ["camera"];
  }

  const sources = [];
  if (args.microphone) {
    sources.push("microphone");
  }
  if (args.systemAudio) {
    sources.push("system audio");
  }
  if (args.windowName) {
    sources.push("window");
  } else if (args.region) {
    sources.push("screen region");
  } else {
    sources.push("screen");
  }
  if (args.camera) {
    sources.push("camera");
  }
  return sources;
}

function recordingTabTitle(args) {
  if (args.onlyMic || args.onlySystemAudio || args.onlyAudio) {
    return "Recording Audio";
  }
  if (args.onlyCamera) {
    return "Recording Camera";
  }
  return "Recording Screen";
}

function helpText(info) {
  const command = info.name;
  const description = info.description || "";
  return `${command} ${info.version}
${description ? `\n${description}\n` : ""}
Usage:
  ${command} [what] [output] [options]
  ${command} mics | cameras | displays | windows | devices
  ${command} permissions

With nothing else, records the main display, internal audio, and the built-in mic.

Examples:
  ${command}                              Screen, internal audio, and mic
  ${command} --internal                   Only internal audio
  ${command} --only-mic                   Only the microphone
  ${command} --both                       Internal audio and mic, no video
  ${command} --internal --mic airpods     Internal audio and that mic, no video
  ${command} --screen --internal          Screen with internal audio, no mic
  ${command} --window Safari --only-mic   One window with just the mic
  ${command} --video-only                 Screen without sound
  ${command} --camera-only --mic          Camera with sound
  ${command} --region --for 30s --in 3
  ${command} --region 120,80,1280,720
  ${command} talk.mp3                     Only sound, saved as talk.mp3
  ${command} mic 30s                      Words work without dashes too
  ${command} --only-audio --separate-audio-tracks
  ${command} --codec hevc --video-bitrate 12m --audio-bitrate 192k --scale 0.75

Sound:
  Naming sounds records only those. Name part of the picture too to record both.
      --only-mic [name]            Record only the microphone as MP3.
                                   Also --mic-only, --microphone.
      --internal                   Record only system/application audio as MP3.
                                   Also --internal-only, --system-audio, --only-system-audio.
      --both                       Record internal audio and the built-in Mac mic as one MP3.
      --only-audio, --audio-only   Record sound without video: both sources, or just the one
                                   you name, such as --audio-only --internal.
      --mic [name]                 Choose a microphone (default: built-in Mac mic). Part of the
                                   name works, such as mac or airpods; if several match,
                                   you choose one by number. Without a name, same as --only-mic.
      --no-mic                     Leave out the microphone.
      --no-system-audio            Leave out system/application audio. Also --no-internal.
      --no-audio                   Leave out all sound. Also --mute, --silent.
      --separate-audio-tracks      Store system audio and microphone as separate editable tracks.
                                   Also --separate-audio, --split-audio.

Picture:
      --screen [number]            Record the screen along with the sounds you name.
      --video-only                 Record the screen without sound. Also --screen-only.
      --no-video                   Same as --audio-only. Also --no-screen.
      --display <number>           Choose a display (default: 1). See the displays command.
      --window, --app <name>       Capture a window by app or title instead of the display.
      --region [x,y,w,h]           Capture a rectangle; omit the value to click-drag one.
      --camera [name]              Overlay a face cam in the recording.
      --only-camera, --camera-only Record only the camera, silent unless you add --mic.
      --camera-size <0-1>          Face-cam width as a fraction of the video (default: 0.22).
      --camera-position <pos>      bottom-right, bottom-left, top-right, or top-left.
      --no-cursor                  Hide the mouse cursor. Also --hide-cursor.

Timing:
  -t, --for, --duration <length>   Stop and save after this long: 30s, 1m30s, 5 minutes, 1:30.
      --in, --delay <length>       Wait this long before recording starts. Also --countdown.

Saving:
  -o, --output <path>              Save to this path, or into it if it is a directory.
      --name <name>                Name the file instead of using a timestamp.
      --location, --dir <dir>      Save into this directory.
      --here                       Save into the current directory (same as --location .).
  -f, --format <format>            mp4 or mov for video (default: mp4); mp3, m4a, wav, aiff, or
                                   caf for audio only (default: mp3). Also --mov, --mp3, ...
      --quality <low|high>         Simple quality preset; fine flags below override it.
      --hevc, --h265               Encode video with HEVC instead of H.264.
      --codec <h264|hevc>          Video codec (default: h264).
      --scale <n>                  Scale video (0-1, or a percent such as 50).
      --fps <number>               Capture frame rate (default: 60).
      --video-bitrate <rate>       Video bitrate, for example 8m or 8000k.
      --audio-bitrate <rate>       Audio bitrate, for example 192k.

Other:
      --list-mics                  List microphones, same as the mics command. Likewise
                                   --list-cameras, --list-displays, --list-windows.
  -h, --help                       Show this help text.
  -v, --version                    Show the package version.

Short flags: -a --audio-only, -i --internal, -m --mic, -c --camera, -w --window.
Spelling is forgiving: --audio-only, --audioOnly, --only-audio, and --just-audio are one option,
every --no-x also works as --without-x, and values can follow a space or =.

Recordings save to ~/Downloads with a timestamped name unless --output, --location, or --here is given.
MP3 files are encoded during capture, so saving only flushes the last moment of audio.
Finalizing shows its progress, for example "Finalizing… 45%".

Keys:
  Enter                            Stop and save.
  Ctrl+C                           Stop and save.
  Ctrl+D                           Discard the recording.
  Esc                              Discard the recording.
`;
}

function setTerminalTabTitle(title) {
  if (!process.stdout.isTTY) {
    return;
  }
  process.title = title;
  process.stdout.write(`\x1b]0;${title}\x07`);
  process.stdout.write(`\x1b]1;${title}\x07`);
}

function restoreTerminalTabTitle(previousTitle) {
  if (!process.stdout.isTTY) {
    return;
  }
  const title = previousTitle || "record";
  process.title = title;
  process.stdout.write(`\x1b]0;${title}\x07`);
  process.stdout.write(`\x1b]1;${title}\x07`);
}
