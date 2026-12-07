import { useEffect, useRef, useState } from "preact/hooks";

/**
 * Two-tap confirmation for actions that are hard to undo (forget this device,
 * leave a session): the first tap arms it and changes the label, a second tap
 * within a few seconds runs it. No dialog, nothing to dismiss.
 */
export function useConfirmTap(action: () => void, windowMs = 3000): [armed: boolean, tap: () => void] {
  const [armed, setArmed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const tap = () => {
    if (timer.current) clearTimeout(timer.current);
    if (armed) {
      setArmed(false);
      action();
      return;
    }
    setArmed(true);
    timer.current = setTimeout(() => setArmed(false), windowMs);
  };

  return [armed, tap];
}
