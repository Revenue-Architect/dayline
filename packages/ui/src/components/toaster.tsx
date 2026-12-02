import { Toaster as Sonner, toast } from "sonner";

/**
 * Toasts (sonner, by Emil Kowalski): a dark pill at the bottom, above the phone's glass bar. Used for
 * undo after a swipe (FR-IN-9: 5 seconds). Mount once in the app shell.
 */
export function Toaster() {
  return (
    <Sonner
      position="bottom-center"
      offset={20}
      mobileOffset={{ bottom: 88 }}
      toastOptions={{
        unstyled: true,
        classNames: {
          toast: "flex w-full items-center gap-3 rounded-2xl bg-toast px-4 py-3 text-sm font-medium text-toast-ink shadow-lift",
          title: "flex-1",
          actionButton: "rounded-full bg-toast-ink/12 px-3 py-1 text-[13px] font-semibold text-toast-ink transition-colors hover:bg-toast-ink/20",
        },
      }}
    />
  );
}

export { toast };
