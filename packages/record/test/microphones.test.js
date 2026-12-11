import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  chooseMicrophone,
  CliError,
  matchMicrophones,
  normalizeName,
  promptForMicrophone,
} from "../src/microphones.js";

const macBook = {
  name: "MacBook Air Microphone",
  id: "BuiltInMicrophoneDevice",
  builtIn: true,
  default: true,
};
const airPods = { name: "AirPods Pro", id: "airpods-1", builtIn: false };
const airPodsFindMy = {
  name: "AirPods Pro - Find My",
  id: "airpods-2",
  builtIn: false,
};
const iPhone = {
  name: "Sam’s iPhone Microphone",
  id: "iphone",
  builtIn: false,
};
const studio = {
  name: "Studio Display Microphone",
  id: "studio",
  builtIn: false,
};
const devices = [macBook, airPods, airPodsFindMy, iPhone, studio];

function names(match) {
  return match.candidates.map((device) => device.name);
}

test("names normalize case, accents, apostrophes, and punctuation", () => {
  assert.equal(normalizeName("Sam’s iPhone"), "sams iphone");
  assert.equal(
    normalizeName("  AirPods Pro - Find My "),
    "airpods pro find my",
  );
  assert.equal(normalizeName("Micrófono USB"), "microfono usb");
});

test("a unique partial name picks the device without asking", () => {
  assert.equal(matchMicrophones("mac", devices).device, macBook);
  assert.equal(matchMicrophones("MAC", devices).device, macBook);
  assert.equal(matchMicrophones("iphone", devices).device, iPhone);
  assert.equal(matchMicrophones("sam's", devices).device, iPhone);
  assert.equal(matchMicrophones("find my", devices).device, airPodsFindMy);
  assert.equal(matchMicrophones("studio mic", devices).device, studio);
});

test("an exact name wins even when it is part of another name", () => {
  assert.equal(matchMicrophones("AirPods Pro", devices).device, airPods);
  assert.equal(matchMicrophones("airpods-pro", devices).device, airPods);
});

test("device IDs and built-in aliases select directly", () => {
  assert.equal(
    matchMicrophones("BuiltInMicrophoneDevice", devices).device,
    macBook,
  );
  assert.equal(matchMicrophones("built-in", devices).device, macBook);
  assert.equal(matchMicrophones("builtin", devices).device, macBook);
  assert.equal(matchMicrophones("internal", devices).device, macBook);
});

test("several matches are returned best first for the picker", () => {
  const airpods = matchMicrophones("airpods", devices);
  assert.equal(airpods.reason, "ambiguous");
  assert.deepEqual(names(airpods), ["AirPods Pro", "AirPods Pro - Find My"]);

  // Names that start with the query come before names that contain it.
  assert.deepEqual(names(matchMicrophones("air", devices)), [
    "AirPods Pro",
    "AirPods Pro - Find My",
    "MacBook Air Microphone",
  ]);

  // Equal matches list the built-in microphone first.
  assert.deepEqual(names(matchMicrophones("microphone", devices)), [
    "MacBook Air Microphone",
    "Sam’s iPhone Microphone",
    "Studio Display Microphone",
  ]);
});

test("letters typed in order still match as a fuzzy fallback", () => {
  assert.equal(matchMicrophones("mbam", devices).device, macBook);
  assert.equal(matchMicrophones("stdisp", devices).device, studio);
  assert.deepEqual(names(matchMicrophones("airpds", devices)), [
    "AirPods Pro",
    "AirPods Pro - Find My",
  ]);
});

test("no match offers every device", () => {
  assert.deepEqual(matchMicrophones("zoom", devices), {
    candidates: devices,
    reason: "none",
  });
  assert.equal(matchMicrophones("  ", devices).reason, "none");
});

test("without a terminal, ambiguity is a usage error that lists the options", async () => {
  await assert.rejects(
    chooseMicrophone({ query: "airpods", devices, interactive: false }),
    (error) =>
      error instanceof CliError &&
      error.exitCode === 2 &&
      /matches more than one device: AirPods Pro, AirPods Pro - Find My\. Use a more specific --mic name/.test(
        error.message,
      ),
  );
  await assert.rejects(
    chooseMicrophone({ query: "zoom", devices, interactive: false }),
    (error) =>
      error.exitCode === 2 &&
      /"zoom" was not found\. Available microphones: MacBook Air Microphone \(built-in\), AirPods Pro/.test(
        error.message,
      ),
  );
  await assert.rejects(
    chooseMicrophone({ query: "mac", devices: [], interactive: false }),
    /No microphones were found/,
  );
  assert.equal(
    await chooseMicrophone({ query: "mac", devices, interactive: false }),
    macBook,
  );
});

function promptSession(query) {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk) => {
    written += chunk;
  });
  const match = matchMicrophones(query, devices);
  const result = promptForMicrophone({ query, ...match, input, output });
  return { input, result, written: () => written };
}

test("the picker lists numbered devices and takes the typed number", async () => {
  const session = promptSession("airpods");
  session.input.write("2\r");
  assert.equal(await session.result, airPodsFindMy);
  assert.equal(
    session.written(),
    `"airpods" matches 2 microphones:\n  [1] AirPods Pro\n  [2] AirPods Pro - Find My\nSelect device: 2\n`,
  );
});

test("the picker rejects anything but a listed number and asks again", async () => {
  const session = promptSession("airpods");
  session.input.write("x\r");
  session.input.write("3\r");
  session.input.write("\r");
  session.input.write("12\x7f\r");
  assert.equal(await session.result, airPods);
  const written = session.written();
  assert.match(
    written,
    /"x" is not one of the options\. Type a number from 1 to 2 and press Enter, or press Esc to cancel\./,
  );
  assert.match(written, /"3" is not one of the options/);
  assert.match(written, /No device selected\./);
  assert.equal(written.match(/Select device: /g).length, 4);
});

test("Ctrl+C and Esc cancel the picker", async () => {
  const interrupted = promptSession("airpods");
  interrupted.input.write("\x03");
  await assert.rejects(
    interrupted.result,
    (error) => error.exitCode === 130 && /cancelled/.test(error.message),
  );

  const escaped = promptSession("airpods");
  escaped.input.write("1\x1b");
  await assert.rejects(escaped.result, (error) => error.exitCode === 130);
});

test("no match shows every device in the picker", async () => {
  const session = promptSession("zoom");
  session.input.write("1\r");
  assert.equal(await session.result, macBook);
  assert.match(
    session.written(),
    /^No microphone matches "zoom"\. Choose one:\n {2}\[1\] MacBook Air Microphone \(built-in\)\n/,
  );
});

test("names for the default devices find them", () => {
  const usb = { name: "USB Mic", id: "usb-1", systemDefault: true };
  const connected = [macBook, usb];
  for (const query of ["default", "internal mic", "Built-in Microphone"]) {
    assert.deepEqual(matchMicrophones(query, connected), { device: macBook });
  }
  assert.deepEqual(matchMicrophones("system default", connected), {
    device: usb,
  });
});
