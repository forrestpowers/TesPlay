import { useCallback, useRef } from 'react';

/** A function that stays the same object from one render to the next but always runs the newest version, so handing it down does not redraw what receives it. */
export function useStableCallback<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  const latest = useRef(callback); latest.current = callback;
  return useCallback((...args: A) => latest.current(...args), []);
}
