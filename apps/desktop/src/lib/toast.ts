import { create } from "zustand";

/** A button on a toast; pressing it also dismisses the toast. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  tone: "success" | "error" | "info";
  message: string;
  /** Under the message, smaller. */
  detail?: string;
  actions?: ToastAction[];
  /** Stays until a button or its close is pressed, or `dismiss`. */
  persist?: boolean;
}

interface ToastState {
  toasts: Toast[];
  push: (toast: Omit<Toast, "id">) => number;
  dismiss: (id: number) => void;
}

let nextId = 1;
const TOAST_MS = 3500;

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (toast) => {
    const id = nextId++;
    set((s) => ({ toasts: [...s.toasts, { ...toast, id }] }));
    if (!toast.persist) setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), TOAST_MS);
    return id;
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export const toast = {
  success: (message: string) => useToastStore.getState().push({ tone: "success", message }),
  error: (message: string) => useToastStore.getState().push({ tone: "error", message }),
  /** Neither good nor bad news: why something the user asked for did not run. */
  info: (message: string) => useToastStore.getState().push({ tone: "info", message }),
  /** One with buttons, or a detail line, or that stays. Returns its id. */
  show: (toast: Omit<Toast, "id">) => useToastStore.getState().push(toast),
  dismiss: (id: number) => useToastStore.getState().dismiss(id),
};
