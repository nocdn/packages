# @nocdn/nvim-temp

Run the latest stable Neovim temporarily on macOS or Linux.

## Install and run

Open Neovim in your current terminal. Over SSH, run the command on the remote
host.

```sh
npx @nocdn/nvim-temp
npx @nocdn/nvim-temp ./file.txt
```

Or use Bun:

```sh
bunx @nocdn/nvim-temp ./file.txt
```

The CLI downloads and verifies the official release archive, then opens the
editor in your current working directory. When you quit Neovim, the CLI
removes the temporary install and you return to your shell. npm or Bun may
cache the launcher separately.

Neovim uses fresh configuration, data, cache, and state paths in the temporary
directory. Changes you save to files you edit persist normally.

## Usage

Pass filenames directly. Put Neovim flags after `--`.

```sh
npx @nocdn/nvim-temp -- -R ./file.txt
npx @nocdn/nvim-temp -- --version
```

| Option              | Purpose                                                |
| ------------------- | ------------------------------------------------------ |
| `--shell-pid <pid>` | Download Neovim and print Bash/Zsh activation commands |
| `-h`, `--help`      | Show launcher usage                                    |
| `-v`, `--version`   | Show the launcher version                              |

## Make `nvim` available for the shell session

If you want to run `nvim` repeatedly in the same Bash or Zsh session, activate
it once to add the temporary executable to `PATH`.

```bash
eval "$(npx --yes @nocdn/nvim-temp --shell-pid "$$" || printf 'false\n')"
nvim ./file.txt
```

Use `command nvim` if you have an alias or shell function named `nvim`.

Run `nvim_temp_deactivate` to remove the temporary install and its `PATH` entry
while keeping the shell open. Activating again replaces the previous install
after the new one succeeds. A detached process removes the temporary install
shortly after the activating shell exits, including on an SSH disconnect that
ends the shell.

## Prerequisites

- Node.js 22.13 or newer and `tar` on the machine running Neovim. Shell
  activation requires Bash or Zsh.
- Outbound HTTPS to GitHub's API and release downloads. `npx` and `bunx` also
  need access to the npm registry to fetch the launcher on first use.
- macOS or Linux on ARM64 or x86-64 with a compatible official Neovim build.
  Alpine and older glibc systems may be incompatible. See the
  [Neovim release notes](https://github.com/neovim/neovim/releases/latest).
- A writable temporary directory that permits execution. Set `TMPDIR` to
  override it. Use a path without colons, apostrophes, or wildcard characters.
  On Linux, the CLI otherwise prefers `XDG_RUNTIME_DIR` when available and
  falls back to the system temp directory. A reboot clears a memory-backed
  directory. Cleanup after a crash or reboot on a disk-backed temporary
  directory depends on the host.

## Develop

```bash
# from the repository root
npm install
npm test --workspace packages/nvim-temp
npm start --workspace packages/nvim-temp -- --help
```

## Publishing

This package lives in the [nocdn/packages](https://github.com/nocdn/packages)
monorepo. After the first release, bump `version` in `package.json` and push
to `main` to publish. See the [repository README](../../README.md#releasing).
