/** True when the page is running inside the Tauri desktop shell. */
export function isTauriShell(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

/**
 * Windows and Linux use the in-app title bar. macOS keeps its native traffic
 * lights and title bar, so the custom bar would duplicate it.
 */
export function usesCustomTitleBar(): boolean {
  return isTauriShell() && !/Mac/i.test(navigator.userAgent);
}
