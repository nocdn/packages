import { access, rm } from "node:fs/promises";
import process from "node:process";
import { setTimeout } from "node:timers/promises";

const [, , shellPid, directory] = process.argv;

// Run independently of the terminal so logout can be detected without
// replacing the invoking shell's EXIT traps or Zsh hooks.
while (true) {
  try {
    process.kill(Number(shellPid), 0);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    await rm(directory, { recursive: true, force: true });
    break;
  }

  try {
    await access(directory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    break;
  }
  await setTimeout(500);
}
