import { useReducedMotion } from "motion/react";
import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";

import type { Item } from "./conversationItems";

type Mode = "following" | "reading" | "returning" | "history";
const remaining = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;

/** Track reading intent independently of DOM height. An append isn't a user scroll,
 * and an animated return has a moving target until its final frame. */
export function useConversationScroll(scroller: RefObject<HTMLDivElement | null>, content: RefObject<HTMLDivElement | null>, items: readonly Item[]) {
  const mode = useRef<Mode>("following");
  const frame = useRef<number | undefined>(undefined);
  const lastTop = useRef(0);
  const [away, setAway] = useState(false);
  const reduceMotion = useReducedMotion();

  const stop = useCallback(() => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
  }, []);
  const update = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    if (mode.current === "following") {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
    setAway(mode.current !== "following" && remaining(el) > 2);
  }, []);
  const read = useCallback(() => {
    stop();
    mode.current = "reading";
  }, [stop]);
  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const moved = el.scrollTop - lastTop.current;
    const resized = Math.abs(el.scrollHeight - el.clientHeight - lastTop.current) > 2;
    if (mode.current === "returning") return;
    if (mode.current === "following" && remaining(el) > 2) {
      // A changing scroll extent may clamp scrollTop before ResizeObserver runs.
      if (resized || moved >= 0) return update();
      read();
    }
    lastTop.current = el.scrollTop;
    if (moved > 0 && remaining(el) <= 2 && mode.current === "reading") mode.current = "following";
    setAway(mode.current !== "following" && remaining(el) > 2);
  }, [read, update]);

  useLayoutEffect(update, [items, update]);
  useLayoutEffect(() => {
    const el = scroller.current!;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    observer.observe(content.current!);
    const wheel = (event: WheelEvent) => {
      const details = (event.target as Element).closest<HTMLElement>("[data-tool-output]");
      if (details && (event.deltaY < 0 ? details.scrollTop > 0 : remaining(details) > 1)) return;
      if (event.deltaY && (mode.current !== "following" || (event.deltaY < 0 && el.scrollTop > 0))) read();
    };
    const pointer = (event: PointerEvent) => {
      const target = event.target as Element;
      if (mode.current === "returning" || target === el || target.closest("button[aria-expanded],summary")) read();
    };
    const key = (event: KeyboardEvent) => {
      if (
        ["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"].includes(event.key) ||
        (["Enter", " "].includes(event.key) && (event.target as Element).closest("button[aria-expanded],summary"))
      )
        read();
    };
    el.addEventListener("wheel", wheel, { passive: true });
    el.addEventListener("pointerdown", pointer);
    el.addEventListener("keydown", key);
    return () => {
      stop();
      observer.disconnect();
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("pointerdown", pointer);
      el.removeEventListener("keydown", key);
    };
  }, [read, stop, update]);

  const latest = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    stop();
    const finish = () => {
      mode.current = "following";
      frame.current = undefined;
      update();
    };
    if (reduceMotion || remaining(el) > el.clientHeight * 3) return finish();
    mode.current = "returning";
    const from = el.scrollTop;
    const started = performance.now();
    const advance = (now: number) => {
      const progress = Math.max(0, Math.min(1, (now - started) / 220));
      if (progress === 1) return finish();
      el.scrollTop = from + (el.scrollHeight - el.clientHeight - from) * (1 - (1 - progress) ** 3);
      frame.current = requestAnimationFrame(advance);
    };
    frame.current = requestAnimationFrame(advance);
  }, [reduceMotion, stop, update]);

  // The virtualizer pins the target before this runs. Measure the exact child,
  // even when its group was collapsed and earlier rows still have estimates.
  const locate = useCallback(
    (target: HTMLElement) => {
      const el = scroller.current;
      if (!el) return;
      stop();
      mode.current = "history";
      target.focus({ preventScroll: true });
      let passes = 0;
      const place = () => {
        if (!target.isConnected) return;
        const rect = target.getBoundingClientRect();
        const bounds = el.getBoundingClientRect();
        const offset = rect.height > bounds.height - 48 ? bounds.height - rect.height - 16 : (bounds.height - rect.height) / 2;
        el.scrollTop += rect.top - bounds.top - offset;
        update();
        if (++passes < 3) frame.current = requestAnimationFrame(place);
        else frame.current = undefined;
      };
      place();
    },
    [stop, update],
  );
  return { away, onScroll, latest, locate, reduceMotion, mode };
}
