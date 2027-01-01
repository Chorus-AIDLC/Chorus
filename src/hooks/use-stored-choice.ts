"use client";

import { useCallback, useEffect, useState } from "react";

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    return allowed.find((v) => v === value) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable (private mode, quota); the choice still works for this visit.
  }
}

/**
 * A small choice (e.g. a list/grid view mode) remembered in localStorage.
 *
 * The state is seeded with `fallback` so the server render and the first client paint match;
 * the stored value is read after mount and applied only if it is one of `allowed`. The setter
 * writes to storage, so the initial fallback never overwrites a stored choice. Storage errors
 * are swallowed and give the fallback.
 */
export function useStoredChoice<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(fallback);
  // Serialized so callers can pass an inline array literal without re-reading storage every render.
  const allowedKey = JSON.stringify(allowed);

  useEffect(() => {
    setValue(readStored(key, JSON.parse(allowedKey) as T[], fallback));
  }, [key, allowedKey, fallback]);

  const choose = useCallback(
    (next: T) => {
      setValue(next);
      writeStored(key, next);
    },
    [key],
  );

  return [value, choose];
}
