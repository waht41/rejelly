import type { TranscriptTurnUpdate } from "../../shared/session/transcript";

const LONG_TURN_MS = 10_000;
const BEL = "\x07";

/** Interactive-only attention signals; the terminal decides how to present BEL. */
export function createTerminalBell(output = process.stdout) {
  let activeTurn: { id: string; startedAt: number } | undefined;

  const ring = () => {
    if (output.isTTY) output.write(BEL);
  };

  return {
    turnUpdated: ({ turnId, status }: TranscriptTurnUpdate) => {
      if (status === "running") {
        // Progress updates share the same timer; an explicit retry can start it again.
        if (activeTurn?.id !== turnId) activeTurn = { id: turnId, startedAt: performance.now() };
        return;
      }
      if (activeTurn?.id !== turnId) return;
      const { startedAt } = activeTurn;
      activeTurn = undefined;
      if (
        (status === "completed" || status === "error") &&
        performance.now() - startedAt >= LONG_TURN_MS
      ) {
        ring();
      }
    },
    approvalRequested: () => {
      if (activeTurn) ring();
    },
  };
}
