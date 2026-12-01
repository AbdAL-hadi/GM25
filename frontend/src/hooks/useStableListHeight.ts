import { useLayoutEffect, useRef, useState } from "react";

/** Reserve the last settled layout only for the duration of the next request. */
export function useStableListHeight(pending: boolean, page: number) {
  const content = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [updateScroll, setUpdateScroll] = useState<number | null>(null);
  const fetching = useRef(pending);
  const pageChange = useRef<{ page: number; focus: boolean } | null>(null);
  useLayoutEffect(() => {
    const cancelUpdate = () => {
      setUpdateScroll(null);
      pageChange.current = null;
    };
    window.addEventListener("popstate", cancelUpdate);
    window.addEventListener("wheel", cancelUpdate, { passive: true });
    window.addEventListener("touchmove", cancelUpdate, { passive: true });
    return () => {
      window.removeEventListener("popstate", cancelUpdate);
      window.removeEventListener("wheel", cancelUpdate);
      window.removeEventListener("touchmove", cancelUpdate);
    };
  }, []);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      if (content.current && !fetching.current)
        setHeight(Math.ceil(content.current.getBoundingClientRect().height));
    });
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    fetching.current = pending;
    if (pending || !content.current) return;
    setHeight(Math.ceil(content.current.getBoundingClientRect().height));
    if (updateScroll !== null) {
      // Cancel native anchoring/focus movement after Apply/Refresh. The browser
      // may clamp this to the natural end of a shorter document; never add space.
      window.scrollTo({ top: updateScroll, behavior: "instant" });
      setUpdateScroll(null);
    }
    const change = pageChange.current;
    pageChange.current = null;
    if (!change || change.page !== page) return;
    // Pagination can remove the focused pager and substantially shorten the page.
    // Reveal the result count/table start only when the reader is below it.
    const top = content.current.getBoundingClientRect().top;
    if (top < 0) window.scrollTo({ top: window.scrollY + top - 24, behavior: "instant" });
    const active = document.activeElement;
    if (change.focus && (active === document.body || active?.closest(".record-pager")))
      content.current
        .querySelector<HTMLElement>(".staff-list-heading")
        ?.focus({ preventScroll: true });
  }, [pending, page, updateScroll]);
  const preparePageChange = (nextPage: number) => {
    setUpdateScroll(null);
    pageChange.current = {
      page: nextPage,
      focus: !!document.activeElement?.closest(".record-pager"),
    };
  };
  const prepareUpdate = () => {
    pageChange.current = null;
    setUpdateScroll(window.scrollY);
  };
  return {
    content,
    minHeight: pending && height ? height : undefined,
    preparePageChange,
    prepareUpdate,
  };
}
