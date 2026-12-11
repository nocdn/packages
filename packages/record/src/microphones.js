import { emitKeypressEvents } from "node:readline";

/** An error that carries the process exit code the CLI should use. */
export class CliError extends Error {
  constructor(message, exitCode, options) {
    super(message, options);
    this.exitCode = exitCode;
  }
}

const builtInAliases = new Set([
  "built in",
  "builtin",
  "internal",
  "default",
  "laptop",
]);

/**
 * Lowercases a device name and reduces it to letters and digits separated by
 * single spaces, so "Sam’s iPhone" and "sams iphone" compare equal.
 */
export function normalizeName(value) {
  return String(value)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['‘’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Finds the microphone a --mic query means. Returns `{ device }` for a single
 * confident match, otherwise `{ candidates, reason }` where reason is
 * "ambiguous" (several devices match) or "none" (candidates is every device).
 *
 * Matching runs in tiers and stops at the first tier with a hit: device ID,
 * aliases ("built-in", "system default"), the exact name, every query word
 * inside the name (the usual case: "mac", "airpods", "iphone mic"), then the
 * query letters in order anywhere in the name ("mbp", "airpds").
 */
export function matchMicrophones(query, devices) {
  const byId = devices.find((device) => device.id === query);
  if (byId) {
    return { device: byId };
  }

  const wanted = normalizeName(query);
  if (!wanted) {
    return { candidates: devices, reason: "none" };
  }

  const alias = wanted.replace(/ (mic|microphone)$/, "");
  if (alias === "system default") {
    const systemDefault = devices.find((device) => device.systemDefault);
    if (systemDefault) {
      return { device: systemDefault };
    }
  }
  if (builtInAliases.has(alias)) {
    const builtIn =
      devices.find((device) => device.default) ??
      devices.find((device) => device.builtIn);
    if (builtIn) {
      return { device: builtIn };
    }
  }

  const exact = devices.filter(
    (device) => normalizeName(device.name) === wanted,
  );
  if (exact.length > 0) {
    return pick(exact);
  }

  const words = wanted.split(" ");
  const byWords = rank(devices, (name) => wordScore(words, name));
  if (byWords.length > 0) {
    return pick(byWords);
  }

  const compact = wanted.replaceAll(" ", "");
  const byLetters = rank(devices, (name) =>
    subsequenceScore(compact, name.replaceAll(" ", "")),
  );
  if (byLetters.length > 0) {
    return pick(byLetters);
  }

  return { candidates: devices, reason: "none" };
}

function pick(candidates) {
  return candidates.length === 1
    ? { device: candidates[0] }
    : { candidates, reason: "ambiguous" };
}

function rank(devices, score) {
  return devices
    .map((device) => ({ device, score: score(normalizeName(device.name)) }))
    .filter((entry) => entry.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        Number(right.device.builtIn) - Number(left.device.builtIn) ||
        left.device.name.localeCompare(right.device.name),
    )
    .map((entry) => entry.device);
}

// Every word must appear in the name. A word that starts the name scores
// highest, then one that starts any word in the name, then one inside a word.
function wordScore(words, name) {
  let score = 0;
  for (const word of words) {
    if (name.startsWith(word)) {
      score += 3;
    } else if (` ${name}`.includes(` ${word}`)) {
      score += 2;
    } else if (name.includes(word)) {
      score += 1;
    } else {
      return 0;
    }
  }
  return score;
}

// The query letters must appear in order. Tighter spans score higher.
function subsequenceScore(query, name) {
  let start = -1;
  let position = -1;
  for (const letter of query) {
    position = name.indexOf(letter, position + 1);
    if (position === -1) {
      return 0;
    }
    if (start === -1) {
      start = position;
    }
  }
  return 1 / (position - start + 1);
}

export function describeMicrophone(device) {
  return device.builtIn ? `${device.name} (built-in)` : device.name;
}

/**
 * Lists the candidates as [1], [2], ... and reads a number typed after
 * "Select device: ". Enter submits; an invalid entry explains itself and asks
 * again; Esc, Ctrl+C, or Ctrl+D cancels. Resolves with the chosen device.
 */
export async function promptForMicrophone({
  query,
  candidates,
  reason,
  input,
  output,
}) {
  const heading =
    reason === "none"
      ? `No microphone matches "${query}". Choose one:`
      : `"${query}" matches ${candidates.length} microphones:`;
  const list = candidates
    .map((device, index) => `  [${index + 1}] ${describeMicrophone(device)}`)
    .join("\n");
  output.write(`${heading}\n${list}\n`);
  const index = await readChoice({ input, output, count: candidates.length });
  return candidates[index];
}

function readChoice({ input, output, count }) {
  return new Promise((resolve, reject) => {
    const wasRaw = Boolean(input.isRaw);
    let answer = "";

    const ask = () => output.write("Select device: ");
    const finish = (settle) => {
      input.off("keypress", onKeypress);
      input.setRawMode?.(wasRaw);
      input.pause();
      output.write("\n");
      settle();
    };
    const onKeypress = (text, key = {}) => {
      if (
        key.name === "escape" ||
        (key.ctrl && (key.name === "c" || key.name === "d"))
      ) {
        finish(() =>
          reject(new CliError("Microphone selection cancelled.", 130)),
        );
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const trimmed = answer.trim();
        const choice = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
        if (choice >= 1 && choice <= count) {
          finish(() => resolve(choice - 1));
          return;
        }
        const problem = trimmed
          ? `"${trimmed}" is not one of the options.`
          : "No device selected.";
        output.write(
          `\n${problem} Type a number from 1 to ${count} and press Enter, or press Esc to cancel.\n`,
        );
        answer = "";
        ask();
        return;
      }
      if (key.name === "backspace") {
        if (answer) {
          answer = answer.slice(0, -1);
          output.write("\b \b");
        }
        return;
      }
      if (text && !key.ctrl && !key.meta && /^[^\p{C}]$/u.test(text)) {
        answer += text;
        output.write(text);
      }
    };

    emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.on("keypress", onKeypress);
    input.resume();
    ask();
  });
}

/**
 * Resolves a --mic query to one device, prompting on a terminal when several
 * devices match (or none do). Without a terminal it fails with exit code 2 and
 * lists the options instead.
 */
export async function chooseMicrophone({
  query,
  devices,
  interactive,
  input,
  output,
}) {
  if (devices.length === 0) {
    throw new CliError("No microphones were found.", 1);
  }
  const match = matchMicrophones(query, devices);
  if (match.device) {
    return match.device;
  }
  if (interactive) {
    return promptForMicrophone({ query, ...match, input, output });
  }
  const names = match.candidates.map(describeMicrophone).join(", ");
  throw new CliError(
    match.reason === "none"
      ? `Microphone "${query}" was not found. Available microphones: ${names}.`
      : `Microphone "${query}" matches more than one device: ${names}. Use a more specific --mic name.`,
    2,
  );
}
