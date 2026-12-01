import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const run = promisify(execFile);
const native = fileURLToPath(new URL("../native/", import.meta.url));
const harness = fileURLToPath(new URL("./mp3-writer.swift", import.meta.url));

test(
  "MP3 recording streams to disk, mixes by timestamp, and saves or discards safely",
  { skip: process.platform !== "darwin" && "requires macOS" },
  async (t) => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), "record-mp3-test-"));
    t.after(() => rm(temporary, { recursive: true, force: true }));

    const shine = path.join(native, "third_party", "shine");
    const sources = (await readdir(shine))
      .filter((file) => file.endsWith(".c"))
      .map((file) => path.join(shine, file));
    sources.push(path.join(native, "mp3_encode.c"));
    const objects = await Promise.all(
      sources.map(async (source) => {
        const object = path.join(temporary, `${path.basename(source, ".c")}.o`);
        await run(
          "xcrun",
          ["clang", "-c", "-O2", "-I", shine, source, "-o", object],
          {
            timeout: 30_000,
          },
        );
        return object;
      }),
    );
    const executable = path.join(temporary, "mp3-writer-test");
    await run(
      "xcrun",
      [
        "swiftc",
        "-swift-version",
        "5",
        "-O",
        "-import-objc-header",
        path.join(native, "record-bridging.h"),
        "-o",
        executable,
        path.join(native, "MP3Writer.swift"),
        path.join(native, "RecorderError.swift"),
        harness,
        ...objects,
      ],
      { timeout: 60_000 },
    );
    await run(executable, [temporary], { timeout: 30_000 });
  },
);
