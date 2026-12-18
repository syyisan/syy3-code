import { create } from "zustand";

type Step = (direction: "previous" | "next") => boolean;

export const useTimelineTurnAction = create<{ readonly step: Step | null }>(() => ({ step: null }));

export function registerTimelineTurnAction(step: Step) {
  useTimelineTurnAction.setState({ step });
  return () => {
    if (useTimelineTurnAction.getState().step === step)
      useTimelineTurnAction.setState({ step: null });
  };
}
