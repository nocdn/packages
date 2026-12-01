import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, realpath, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import { nvimWrapper } from "./shell.js";

const exec = promisify(execFile);
const upstream = "https://github.com/neovim/neovim";
const latestRelease =
  "https://api.github.com/repos/neovim/neovim/releases/latest";

export function archiveName(platform, arch) {
  const system = { darwin: "macos", linux: "linux" }[platform];
  const cpu = { arm64: "arm64", x64: "x86_64" }[arch];
  if (!system || !cpu) {
    throw new Error(
      `Unsupported platform ${platform}/${arch}. Use macOS or Linux on ARM64 or x86-64.`,
    );
  }
  return `nvim-${system}-${cpu}.tar.gz`;
}

export async function makeSessionDirectory(platform, env) {
  const runtime = platform === "linux" && env.XDG_RUNTIME_DIR;
  if (
    !env.TMPDIR &&
    runtime &&
    path.isAbsolute(runtime) &&
    !runtime.includes(":")
  ) {
    try {
      return await createDirectory(runtime);
    } catch (error) {
      if (
        !["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EROFS"].includes(error.code)
      )
        throw error;
    }
  }
  return createDirectory(env.TMPDIR || tmpdir());
}

async function createDirectory(base) {
  const directory = await realpath(base);
  if (directory.includes(":")) {
    throw new Error(
      "The temporary directory contains a colon, which cannot be used in PATH. Set TMPDIR to another directory.",
    );
  }
  return mkdtemp(path.join(directory, "nvim-temp-"));
}

export async function installNeovim(
  directory,
  archive,
  { fetch, env, signal, stderr },
) {
  const metadata = await request(fetch, latestRelease, signal, 15_000);
  const release = await metadata.json();
  const asset = release.assets?.find(({ name }) => name === archive);
  if (!/^v\d+\.\d+\.\d+$/.test(release.tag_name) || !asset) {
    throw new Error(
      `GitHub's latest stable release did not provide ${archive}.`,
    );
  }
  if (
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0
  ) {
    throw new Error(
      `GitHub did not provide a valid size and SHA-256 digest for ${archive}.`,
    );
  }

  stderr.write(`Downloading Neovim ${release.tag_name} (${archive})…\n`);
  const url = `${upstream}/releases/download/${release.tag_name}/${archive}`;
  const download = path.join(directory, archive);
  await downloadArchive(fetch, url, asset, download, signal);

  const install = path.join(directory, "neovim");
  await mkdir(install);
  try {
    await exec(
      "tar",
      [
        "-xzf",
        download,
        "-C",
        install,
        "--strip-components",
        "1",
        "--no-same-owner",
      ],
      {
        env: { ...env, TAR_OPTIONS: "" },
        signal,
        timeout: 30_000,
      },
    );
  } catch (error) {
    const message =
      error.code === "ENOENT"
        ? "Install tar to extract Neovim."
        : `Could not extract ${archive}. ${error.stderr?.trim() || error.message}`;
    throw new Error(message, { cause: error });
  }
  await unlink(download);

  const bin = path.join(directory, "bin");
  await mkdir(bin);
  const wrapper = path.join(bin, "nvim");
  await writeFile(wrapper, nvimWrapper(directory), { mode: 0o700 });
  try {
    await exec(
      wrapper,
      [
        "--headless",
        "-i",
        "NONE",
        "-n",
        `+lua if vim.v.errmsg ~= "" or vim.fn.filereadable(vim.env.VIMRUNTIME .. "/doc/help.txt") ~= 1 then vim.cmd.cquit() end`,
        "+qa!",
      ],
      { env, signal, timeout: 10_000 },
    );
  } catch (error) {
    const reason = error.stderr?.trim() || error.message;
    let hint =
      "The official Linux builds require compatible glibc, and the macOS builds require a supported macOS version.";
    if (error.code === "EACCES") {
      hint =
        "Set TMPDIR to a writable directory on a filesystem that permits execution.";
    } else if (reason.includes("E79: Cannot expand wildcards")) {
      hint = "Set TMPDIR to a path without apostrophes or wildcard characters.";
    }
    throw new Error(
      `Could not start Neovim from ${directory}. ${reason.split(/\r?\n/, 1)[0]} ${hint}`,
      { cause: error },
    );
  }
  return wrapper;
}

async function request(fetch, url, signal, timeout) {
  let response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
  } catch (error) {
    throw new Error(`Could not reach GitHub at ${url}. ${error.message}`, {
      cause: error,
    });
  }
  if (!response.ok) {
    await response.body?.cancel();
    const rateLimited =
      response.status === 429 ||
      response.headers.get("x-ratelimit-remaining") === "0";
    const hint = rateLimited
      ? " GitHub rate limit reached. Try again later."
      : "";
    throw new Error(
      `GitHub returned HTTP ${response.status} for ${url}.${hint}`,
    );
  }
  return response;
}

async function downloadArchive(fetch, url, asset, file, signal) {
  const response = await request(fetch, url, signal, 120_000);
  if (!response.body) throw new Error("GitHub returned an empty download.");

  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    response.body,
    async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > asset.size)
          throw new Error("Neovim download exceeded its expected size.");
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
    { signal },
  );
  if (size !== asset.size || `sha256:${hash.digest("hex")}` !== asset.digest) {
    throw new Error(
      "Neovim download did not match the size and SHA-256 digest from GitHub.",
    );
  }
}
