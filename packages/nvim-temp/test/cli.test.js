import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { runCli } from "../src/cli.js";
import { archiveName } from "../src/install.js";

const bin = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
const archive = "nvim-linux-arm64.tar.gz";
const download = `https://github.com/neovim/neovim/releases/download/v1.2.3/${archive}`;
const metadata = "https://api.github.com/repos/neovim/neovim/releases/latest";

async function invoke(args, options = {}) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(args, {
    stdout: { write: (chunk) => (stdout += chunk) },
    stderr: { write: (chunk) => (stderr += chunk) },
    fetch: () => assert.fail("unexpected network request"),
    ...options,
  });
  return { stdout, stderr, exitCode };
}

test("the executable prints help and its package version", async () => {
  const pkg = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url)),
  );
  for (const args of [["-h"], ["--help"], ["-v"], ["--version"]]) {
    const result = spawnSync(process.execPath, [bin, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    if (["-h", "--help"].includes(args[0])) {
      assert.match(result.stdout, /Usage:/);
      assert.match(result.stdout, /npx --yes @nocdn\/nvim-temp \[file/);
      assert.match(result.stdout, /--shell-pid "\$\$"/);
    } else {
      assert.equal(result.stdout, `${pkg.version}\n`);
    }
  }
});

test("invalid flags and PID values report usage without downloading", async () => {
  for (const args of [
    ["--nope"],
    ["--shell-pid"],
    ["--shell-pid=0"],
    ["--shell-pid=-1"],
    ["--shell-pid=foo"],
    ["--shell-pid=2147483648"],
    ["--shell-pid=1", "file.txt"],
    ["--shell-pid=1", "--", "--headless"],
  ]) {
    const result = await invoke(args);
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /nvim-temp --help/);
  }
});

test("selects the four official Unix archives and rejects unsupported platforms", async () => {
  assert.equal(archiveName("linux", "arm64"), "nvim-linux-arm64.tar.gz");
  assert.equal(archiveName("linux", "x64"), "nvim-linux-x86_64.tar.gz");
  assert.equal(archiveName("darwin", "arm64"), "nvim-macos-arm64.tar.gz");
  assert.equal(archiveName("darwin", "x64"), "nvim-macos-x86_64.tar.gz");
  for (const [platform, arch] of [
    ["win32", "arm64"],
    ["linux", "ia32"],
  ]) {
    const result = await invoke(["--shell-pid", String(process.pid)], {
      platform,
      arch,
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Unsupported platform/);
  }
});

async function fixture(
  t,
  editor = `printf '%s\\n' "$XDG_STATE_HOME" "$VIMRUNTIME" "$@"`,
) {
  const root = await mkdtemp(path.join(tmpdir(), "nvim 'temp' $test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const temp = path.join(root, "tmp");
  const fakeInstall = path.join(root, "fixture", "nvim-linux-arm64", "bin");
  await mkdir(temp);
  await mkdir(fakeInstall, { recursive: true });
  await writeFile(
    path.join(fakeInstall, "nvim"),
    `#!/bin/sh
${editor}
`,
    { mode: 0o700 },
  );
  const bytes = execFileSync(
    "tar",
    ["-czf", "-", "-C", path.join(root, "fixture"), "nvim-linux-arm64"],
    { timeout: 5000 },
  );
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    ZDOTDIR: root,
    TMPDIR: temp,
    VIMRUNTIME: "original",
    XDG_STATE_HOME: "original",
  };

  return { root, temp, env, bytes, digest };
}

test("runs Neovim directly, forwards arguments and exit status, and removes the install", async (t) => {
  const setup = await fixture(
    t,
    `
if [ "$1" = --headless ] && [ "$2" = -i ]; then exit 0; fi
[ -f "$0" ] || exit 100
printf '%s\\n' "$#" "$@" > "$EDITOR_OUTPUT"
exit "$EDITOR_EXIT"
`,
  );
  const output = path.join(setup.root, "editor-output");

  for (const { args, expected, code } of [
    { args: [], expected: ["0"], code: 0 },
    {
      args: ["file with spaces.txt"],
      expected: ["1", "file with spaces.txt"],
      code: 0,
    },
    {
      args: ["--", "--headless", "+cquit 23"],
      expected: ["2", "--headless", "+cquit 23"],
      code: 23,
    },
  ]) {
    const result = await invoke(args, {
      platform: "linux",
      arch: "arm64",
      env: { ...setup.env, EDITOR_OUTPUT: output, EDITOR_EXIT: String(code) },
      fetch: releaseFetch(setup),
    });
    assert.equal(result.exitCode, code, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Downloading Neovim v1.2.3/);
    assert.equal(await readFile(output, "utf8"), `${expected.join("\n")}\n`);
    await rm(output);
    assert.deepEqual(await readdir(setup.temp), []);
  }
});

function releaseFetch({ bytes, digest }, responses = {}) {
  return (url) => {
    if (url === metadata) {
      return (
        responses.metadata ??
        Response.json({
          tag_name: "v1.2.3",
          assets: [{ name: archive, size: bytes.length, digest }],
        })
      );
    }
    assert.equal(url, download);
    return responses.download ?? new Response(bytes);
  };
}

test("a failed download leaves no files and prints no activation code", async (t) => {
  const setup = await fixture(t);
  for (const [fetch, message] of [
    [
      releaseFetch(setup, { metadata: new Response("limit", { status: 429 }) }),
      /GitHub rate limit/,
    ],
    [
      releaseFetch({ ...setup, digest: `sha256:${"0".repeat(64)}` }),
      /SHA-256 digest/,
    ],
    [
      releaseFetch(setup, {
        download: new Response(setup.bytes.subarray(0, -1)),
      }),
      /expected size|did not match/,
    ],
    [
      releaseFetch(setup, {
        download: new Response(Buffer.concat([setup.bytes, Buffer.from("x")])),
      }),
      /exceeded its expected size/,
    ],
  ]) {
    const result = await invoke(["--shell-pid", String(process.pid)], {
      platform: "linux",
      arch: "arm64",
      env: setup.env,
      fetch,
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
    assert.deepEqual(await readdir(setup.temp), []);
  }
});

for (const [shellName, args] of [
  ["bash", ["--noprofile", "--norc", "-s"]],
  ["zsh", ["-f", "-s"]],
]) {
  test(
    `${shellName} activates in place, replaces an install, and cleans up`,
    { timeout: 15_000 },
    async (t) => {
      const setup = await fixture(t);
      const shell = spawn(shellName, args, { cwd: setup.root, env: setup.env });
      t.after(() => shell.kill());
      try {
        await once(shell, "spawn");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        t.skip(`${shellName} is unavailable`);
        return;
      }

      let stdout = "";
      let stderr = "";
      shell.stdout.setEncoding("utf8").on("data", (data) => {
        stdout += data;
      });
      shell.stderr.setEncoding("utf8").on("data", (data) => {
        stderr += data;
      });
      const closed = once(shell, "close");

      async function install() {
        const result = await invoke(["--shell-pid", String(shell.pid)], {
          platform: "linux",
          arch: "arm64",
          env: setup.env,
          fetch: releaseFetch(setup),
        });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.match(result.stderr, /Downloading Neovim v1.2.3/);
        return result.stdout;
      }

      const first = await install();
      const second = await install();
      const third = await install();
      shell.stdin.end(`
set -e
before_pid=$$
before_cwd=$PWD
before_path=$PATH
trap 'printf "%s\\n" original-exit-trap' EXIT
${first}
[ "$$" = "$before_pid" ]
[ "$PWD" = "$before_cwd" ]
[ "$XDG_STATE_HOME" = original ]
first=$(command -v nvim)
nvim 'two words'
${second}
[ ! -e "$first" ]
second=$(command -v nvim)
[ "$second" != "$first" ]
export PATH="/added:$PATH:/also-added"
nvim_temp_deactivate
[ ! -e "$second" ]
[ "$PATH" = "/added:$before_path:/also-added" ]
${third}
[ -x "$(command -v nvim)" ]
exit
`);
      assert.deepEqual(await closed, [0, null], stderr);
      const [state, runtime, argument, trap] = stdout.trimEnd().split("\n");
      assert.equal(path.basename(state), "state");
      assert.equal(
        path.dirname(path.dirname(state)),
        await realpath(setup.temp),
      );
      assert.equal(runtime, "");
      assert.equal(argument, "two words");
      assert.equal(trap, "original-exit-trap");
      for (let n = 0; n < 40 && (await readdir(setup.temp)).length; n++) {
        await setTimeout(100);
      }
      assert.deepEqual(await readdir(setup.temp), []);
    },
  );
}
