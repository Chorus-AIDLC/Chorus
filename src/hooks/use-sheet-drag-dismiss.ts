"use client";

import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

/** Distance (px) a bottom sheet must be dragged down by its handle before it dismisses. */
export const MOBILE_SHEET_DISMISS_THRESHOLD_PX = 96;

/**
 * Drag-to-dismiss for a mobile bottom Sheet, driven from its top handle only.
 * Attach `sheetRef` to the SheetContent and spread `handleProps` onto the handle element.
 * While dragging, the sheet follows the pointer downwards; release past the threshold calls
 * `onDismiss`, otherwise the sheet springs back (instantly under prefers-reduced-motion).
 * Shared by the Agent Session chat sheet and the swarm run sheet so both behave the same.
 */
export function useSheetDragDismiss(onDismiss: () => void, thresholdPx = MOBILE_SHEET_DISMISS_THRESHOLD_PX) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startY: number } | null>(null);
  const cleanupTimerRef = useRef<number | null>(null);

  const clearDragStyles = useCallback(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    sheet.style.transform = "";
    sheet.style.transition = "";
    sheet.style.willChange = "";
  }, []);

  const clearCleanupTimer = useCallback(() => {
    if (cleanupTimerRef.current !== null) {
      window.clearTimeout(cleanupTimerRef.current);
      cleanupTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      clearCleanupTimer();
      clearDragStyles();
    },
    [clearCleanupTimer, clearDragStyles],
  );

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    clearCleanupTimer();
    clearDragStyles();
    dragRef.current = { pointerId: event.pointerId, startY: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (sheetRef.current) {
      sheetRef.current.style.transition = "none";
      sheetRef.current.style.willChange = "transform";
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !sheetRef.current) return;
    event.preventDefault();
    const distance = Math.max(0, event.clientY - drag.startY);
    sheetRef.current.style.transform = `translate3d(0, ${distance}px, 0)`;
  };

  const finish = (event: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }

    const distance = Math.max(0, event.clientY - drag.startY);
    if (!cancelled && distance >= thresholdPx) {
      clearDragStyles();
      onDismiss();
      return;
    }

    const sheet = sheetRef.current;
    if (!sheet) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    sheet.style.transition = reduceMotion ? "none" : "transform 180ms ease-out";
    sheet.style.transform = "translate3d(0, 0, 0)";
    cleanupTimerRef.current = window.setTimeout(
      () => {
        clearDragStyles();
        cleanupTimerRef.current = null;
      },
      reduceMotion ? 0 : 200,
    );
  };

  return {
    sheetRef,
    handleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => finish(event),
      onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => finish(event, true),
    },
  };
}
