/**
 * Shows "Finalizing… 45%" on one line that updates in place on a terminal.
 * When the recorder reports no percentage (video and AAC files are finished by
 * macOS in one opaque step), it shows the elapsed seconds instead. Without a
 * terminal it prints a single "Finalizing recording…" line.
 */
export function createFinalizeStatus(
  stream,
  { now = Date.now, refreshMs = 250 } = {},
) {
  const interactive = Boolean(stream.isTTY);
  let active = false;
  let startedAt = 0;
  let percent = null;
  let timer = null;

  const text = () => {
    if (percent !== null) {
      return `Finalizing… ${percent}%`;
    }
    const seconds = Math.floor((now() - startedAt) / 1000);
    return seconds >= 1 ? `Finalizing… ${seconds}s` : "Finalizing…";
  };
  const render = () => stream.write(`\r\x1b[2K${text()}`);

  return {
    start() {
      if (active) {
        return;
      }
      active = true;
      startedAt = now();
      if (!interactive) {
        stream.write("\nFinalizing recording…\n");
        return;
      }
      stream.write("\n");
      render();
      timer = setInterval(render, refreshMs);
      timer.unref?.();
    },

    update(value) {
      const next = Math.max(0, Math.min(100, Math.floor(Number(value))));
      if (!Number.isFinite(next) || (percent !== null && next <= percent)) {
        return;
      }
      percent = next;
      if (active && interactive) {
        render();
      }
    },

    /** Clears the line, runs `print`, then redraws the line below its output. */
    interrupt(print) {
      if (!active || !interactive) {
        print();
        return;
      }
      stream.write("\r\x1b[2K");
      print();
      render();
    },

    /** Leaves the final state on screen and moves to a fresh line. */
    end() {
      if (!active) {
        return;
      }
      active = false;
      clearInterval(timer);
      timer = null;
      if (interactive) {
        render();
        stream.write("\n");
      }
    },
  };
}
