import { useLayoutEffect, useRef, useState } from "react";

/** Keep loading, errors and shorter results from clamping the current scroll position. */
export function useStableListHeight() {
  const content = useRef<HTMLDivElement>(null);
  const [minHeight, setMinHeight] = useState(320);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      if (content.current) {
        const height = Math.ceil(content.current.getBoundingClientRect().height);
        setMinHeight((previous) => Math.max(previous, height));
      }
    });
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, []);
  return { content, minHeight };
}
