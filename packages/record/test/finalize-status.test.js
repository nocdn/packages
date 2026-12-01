import assert from "node:assert/strict";
import test from "node:test";

import { createFinalizeStatus } from "../src/finalize-status.js";

function fakeStream(isTTY) {
  const stream = {
    isTTY,
    output: "",
    write(chunk) {
      stream.output += chunk;
      return true;
    },
  };
  return stream;
}

const clear = "\r\x1b[2K";

test("a terminal shows the finalize percentage on one updating line", () => {
  const stream = fakeStream(true);
  const status = createFinalizeStatus(stream, { refreshMs: 60_000 });

  status.start();
  status.update(45);
  status.update(30);
  status.update(99.7);
  status.update(100);
  status.end();
  status.end();

  assert.equal(
    stream.output,
    [
      `\n${clear}Finalizing…`,
      `${clear}Finalizing… 45%`,
      `${clear}Finalizing… 99%`,
      `${clear}Finalizing… 100%`,
      `${clear}Finalizing… 100%\n`,
    ].join(""),
  );
});

test("without a percentage the terminal line counts elapsed seconds", () => {
  const stream = fakeStream(true);
  let now = 1_000;
  const status = createFinalizeStatus(stream, {
    now: () => now,
    refreshMs: 60_000,
  });

  status.start();
  now = 3_400;
  status.end();

  assert.equal(stream.output, `\n${clear}Finalizing…${clear}Finalizing… 2s\n`);
});

test("messages printed while finalizing keep the line intact", () => {
  const stream = fakeStream(true);
  const status = createFinalizeStatus(stream, { refreshMs: 60_000 });

  status.start();
  status.update(50);
  status.interrupt(() => stream.write("Press Ctrl+C again to force quit.\n"));
  status.end();

  assert.equal(
    stream.output,
    `\n${clear}Finalizing…${clear}Finalizing… 50%${clear}Press Ctrl+C again to force quit.\n${clear}Finalizing… 50%${clear}Finalizing… 50%\n`,
  );
});

test("logs and pipes get a single plain finalizing line", () => {
  const stream = fakeStream(false);
  const status = createFinalizeStatus(stream);

  status.start();
  status.update(45);
  status.interrupt(() => stream.write("note\n"));
  status.end();

  assert.equal(stream.output, "\nFinalizing recording…\nnote\n");
});

test("updates before the recorder starts finalizing are kept quietly", () => {
  const stream = fakeStream(true);
  const status = createFinalizeStatus(stream, { refreshMs: 60_000 });

  status.update(80);
  status.end();
  assert.equal(stream.output, "");

  status.start();
  status.end();
  assert.equal(
    stream.output,
    `\n${clear}Finalizing… 80%${clear}Finalizing… 80%\n`,
  );
});
