import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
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
  let values;

  try {
    ({ values } = parseArgs({ args: argv, options, strict: true }));
  } catch (error) {
    stderr.write(`Error: ${error.message}\nRun ${command} --help for usage.\n`);
    return 2;
  }

  if (values.help || argv.length === 0) {
    stdout.write(helpText(pkg, command));
    return 0;
  }
  if (values.version) {
    stdout.write(`${pkg.version}\n`);
    return 0;
  }

  const pid = values["shell-pid"] ?? "";
  if (!/^[1-9]\d*$/.test(pid) || Number(pid) > 2147483647) {
    stderr.write(
      `Error: --shell-pid must be the PID of your current shell. In Bash or Zsh, run:\n  ${activationCommand}\nRun ${command} --help for usage.\n`,
    );
    return 2;
  }

  const controller = new AbortController();
  const signals = new Map([
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]);
  let interrupted;
  const interrupt = (signal) => {
    interrupted = signals.get(signal);
    controller.abort();
  };
  for (const signal of signals.keys()) process.on(signal, interrupt);

  let directory;
  try {
    const archive = archiveName(platform, arch);
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      throw new Error(
        `Could not monitor shell PID ${pid}. Run from the shell you want to activate.`,
        {
          cause: error,
        },
      );
    }
    directory = await makeSessionDirectory(platform, env);
    await installNeovim(directory, archive, {
      fetch,
      env,
      signal: controller.signal,
      stderr,
    });
    controller.signal.throwIfAborted();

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
    return 0;
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true });
    if (interrupted) {
      stderr.write("Neovim setup interrupted.\n");
      return interrupted;
    }
    stderr.write(`Error: ${error.message}\n`);
    return 1;
  } finally {
    for (const signal of signals.keys()) process.off(signal, interrupt);
  }
}

function helpText(pkg, command) {
  return `${pkg.name} ${pkg.version}

${pkg.description}

Activate in your current Bash or Zsh shell:
  ${activationCommand}
  nvim file.txt
  nvim_temp_deactivate

Usage:
  ${command} --shell-pid <pid>

Options:
      --shell-pid <pid>  Download Neovim and print shell activation commands
  -h, --help             Show this help text
  -v, --version          Show the package version

The download is removed when the shell exits or you run nvim_temp_deactivate.
Requires Node.js 22.13+, tar, and access to GitHub Releases.
`;
}
