'use client';

import * as React from 'react';

/**
 * Debounced mirror of a value. The chunking playground re-runs the whole
 * pipeline on every control change, so the controls stay instantly responsive
 * while the expensive work waits for the user to stop moving the slider.
 */
export function useDebounced<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}

/** Runs `fn` when `value` changes, skipping the first render. */
export function useOnChange<T>(value: T, fn: (value: T) => void) {
  const first = React.useRef(true);
  const ref = React.useRef(fn);
  ref.current = fn;
  React.useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    ref.current(value);
  }, [value]);
}

export function useLocalStorage<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = React.useState<T>(initial);
  React.useEffect(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null) setValue(JSON.parse(raw) as T);
    } catch {
      /* storage unavailable or corrupt — keep the default */
    }
  }, [key]);
  const set = React.useCallback(
    (v: T) => {
      setValue(v);
      try {
        localStorage.setItem(key, JSON.stringify(v));
      } catch {
        /* non-fatal */
      }
    },
    [key],
  );
  return [value, set];
}
