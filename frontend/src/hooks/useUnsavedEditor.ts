import { useEffect, useRef } from "react";
import { pick, type Lang } from "../i18n";

export function useUnsavedEditor(enabled: boolean, dirty: boolean, lang: Lang) {
  const changed = useRef(dirty);
  changed.current = dirty;
  useEffect(() => {
    if (!enabled) return;
    const unload = (event: BeforeUnloadEvent) => {
      if (changed.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const navigate = (event: Event) => {
      const next = (event as CustomEvent<string>).detail;
      const fromPath =
        (event as Event & { fromPath?: string }).fromPath ?? window.location.pathname;
      if (new URL(next, window.location.origin).pathname === fromPath) return;
      if (
        changed.current &&
        !window.confirm(
          pick(
            lang,
            "لديك تغييرات غير محفوظة. هل تريد المغادرة وفقدانها؟",
            "You have unsaved changes. Leave and discard them?",
          ),
        )
      )
        event.preventDefault();
    };
    window.addEventListener("beforeunload", unload);
    window.addEventListener("voic:before-navigation", navigate);
    return () => {
      window.removeEventListener("beforeunload", unload);
      window.removeEventListener("voic:before-navigation", navigate);
    };
  }, [enabled, lang]);
  return () => {
    changed.current = false;
  };
}
