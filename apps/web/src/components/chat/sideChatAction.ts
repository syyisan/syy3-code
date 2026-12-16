import { create } from "zustand";

export const useSideChatAction = create<{ readonly open: (() => void) | null }>(() => ({
  open: null,
}));

export function registerSideChatAction(open: () => void) {
  useSideChatAction.setState({ open });
  return () => {
    if (useSideChatAction.getState().open === open) useSideChatAction.setState({ open: null });
  };
}
