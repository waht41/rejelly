import { resetDecisionArbiter, runDecisionSession } from "./arbiter";
import { resetDecisionStore, useDecisionStore } from "./decisionStore";
import type { OperatorDecision, OperatorDecisionSession } from "./model";

export function createOperatorDecision(onChoiceRequested?: () => void): OperatorDecision {
  const session: OperatorDecisionSession = {
    requestChoice: (request) => {
      const pending = useDecisionStore.getState().requestChoice(request);
      if (onChoiceRequested && useDecisionStore.getState().pending.type === "choice") {
        onChoiceRequested();
      }
      return pending;
    },
    requestManager: (request) => useDecisionStore.getState().requestManager(request),
    requestConfirm: (message, initial, view) =>
      useDecisionStore.getState().requestConfirm(message, initial, view),
    requestText: (label) => useDecisionStore.getState().requestText(label),
  };

  return {
    run: (operation) => runDecisionSession(() => operation(session)),
    requestChoice: (request) => runDecisionSession(() => session.requestChoice(request)),
    requestManager: (request) => runDecisionSession(() => session.requestManager(request)),
  };
}

export function resetOperatorDecisionSession(): void {
  resetDecisionArbiter();
  resetDecisionStore();
}
