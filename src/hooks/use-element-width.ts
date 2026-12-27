"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Observes an element's content-box width and keeps `select(width, previous)`, so callers re-render
 * only when the selected value changes. Null on the server and until the first measurement.
 */
export function useElementWidth<T extends Element, R>(
  select: (width: number, previous: R | null) => R,
): [(node: T | null) => void, R | null] {
  const [node, setNode] = useState<T | null>(null);
  const [selected, setSelected] = useState<R | null>(null);
  const ref = useCallback((next: T | null) => setNode(next), []);
  // Read through a ref so an inline `select` does not reconnect the observer each render.
  const selectRef = useRef(select);
  selectRef.current = select;

  useEffect(() => {
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSelected((previous) => selectRef.current(entry.contentRect.width, previous));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);

  return [ref, selected];
}
