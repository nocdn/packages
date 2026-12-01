import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { constants } from "node:os";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { archiveName, installNeovim, makeSessionDirectory } from "./install.js";
import { shellActivation } from "./shell.js";

const options = {
  "shell-pid": { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};
const activationCommand =
  'eval "$(npx --yes @nocdn/nvim-temp --shell-pid "$$" || printf \'false\\n\')"';

export async function runCli(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    packageInfo,
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    fetch = globalThis.fetch,
  } = {},
) {
  const pkg =
    packageInfo ??
    JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );
  const command = Object.keys(pkg.bin)[0];
  const separator = argv.indexOf("--");
  const launcherArgs = separator === -1 ? argv : argv.slice(0, separator);
  const editorArgs = separator === -1 ? [] : argv.slice(separator + 1);
  let values;
  let files;

  try {
    ({ values, positionals: files } = parseArgs({
      args: launcherArgs,
      options,
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    stderr.write(`Error: ${error.message}\nRun ${command} --help for usage.\n`);
    return 2;
  }

  if (values.help) {
    stdout.write(helpText(pkg, command));
    return 0;
  }
  if (values.version) {
    stdout.write(`${pkg.version}\n`);
    return 0;
  }

  const pid = values["shell-pid"];
  if (
    pid !== undefined &&
    (!/^[1-9]\d*$/.test(pid) || Number(pid) > 2147483647)
  ) {
    stderr.write(
      `Error: --shell-pid must be the PID of your current shell. In Bash or Zsh, run:\n  ${activationCommand}\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }
  if (pid && (files.length || editorArgs.length)) {
    stderr.write(
      `Error: --shell-pid only prints activation commands. Run ${command} --help for usage.\n`,
    );
    return 2;
  }

  const controller = new AbortController();
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
  let interrupted;
  let editorProcess;
  const interrupt = (signal) => {
    interrupted = 128 + constants.signals[signal];
    controller.abort();
    editorProcess?.kill(signal);
  };
  for (const signal of signals) process.on(signal, interrupt);

  let directory;
  let activated = false;
  try {
    const archive = archiveName(platform, arch);
    if (pid) {
      try {
        process.kill(Number(pid), 0);
      } catch (error) {
        throw new Error(
          `Could not monitor shell PID ${pid}. Run from the shell you want to activate.`,
          { cause: error },
        );
      }
    }
    directory = await makeSessionDirectory(platform, env);
    const editor = await installNeovim(directory, archive, {
      fetch,
      env,
      signal: controller.signal,
      stderr,
    });
    controller.signal.throwIfAborted();

    if (!pid) {
      editorProcess = spawn(editor, [...files, ...editorArgs], {
        env,
        stdio: "inherit",
      });
      const [code, signal] = await once(editorProcess, "exit");
      return interrupted ?? code ?? 128 + constants.signals[signal];
    }

    const worker = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./session-cleanup.js", import.meta.url)),
        pid,
        directory,
      ],
      { detached: true, stdio: "ignore" },
    );
    await once(worker, "spawn");
    worker.unref();
    controller.signal.throwIfAborted();

    stdout.write(shellActivation(directory));
    activated = true;
    return 0;
  } catch (error) {
    if (interrupted) {
      stderr.write("Neovim setup interrupted.\n");
      return interrupted;
    }
    stderr.write(`Error: ${error.message}\n`);
    return 1;
  } finally {
    try {
      if (directory && !activated)
        await rm(directory, { recursive: true, force: true });
    } finally {
      for (const signal of signals) process.off(signal, interrupt);
    }
  }
}

function helpText(pkg, command) {
  return `${pkg.name} ${pkg.version}

${pkg.description}

Usage:
  npx --yes @nocdn/nvim-temp [file ...] [-- <nvim-arg> ...]
  ${command} [file ...] [-- <nvim-arg> ...]
  ${command} --shell-pid <pid>

Neovim opens in this terminal. Quitting it removes the temporary install.
Use -- to pass flags directly to Neovim.

Options:
      --shell-pid <pid>  Download Neovim and print shell activation commands
  -h, --help             Show this help text
  -v, --version          Show the package version

To make plain nvim available in your current Bash or Zsh shell:
  ${activationCommand}
  nvim file.txt
  nvim_temp_deactivate

Requires Node.js 22.13+, tar, and access to GitHub Releases.
`;
}
