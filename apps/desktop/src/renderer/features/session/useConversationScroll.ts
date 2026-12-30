import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";

import type { Item } from "./conversationItems";

type Mode = "following" | "reading" | "returning" | "history";
const remaining = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;

/** Ease a new line into view. Snap large inserts and settle the last two
 * pixels to avoid stalling on fractional offsets. A smaller scrollTop away
 * from the end means the reader moved up before the scroll event arrived. */
export function followPosition(top: number, lastTop: number, bottom: number, elapsed: number, smooth: boolean): number | null {
  const gap = bottom - top;
  if (gap > 2 && top < lastTop - 0.5) return null;
  if (!smooth || gap <= 2 || gap > 96) return bottom;
  if (elapsed <= 0) return top;
  return Math.min(bottom, top + Math.max(1, gap * (1 - Math.exp(-elapsed / 30))));
}

/** Track reading intent independently of DOM height. An append isn't a user scroll,
 * and an animated return has a moving target until its final frame. */
export function useConversationScroll(scroller: RefObject<HTMLDivElement | null>, content: RefObject<HTMLDivElement | null>, items: readonly Item[]) {
  const mode = useRef<Mode>("following");
  const frame = useRef<number | undefined>(undefined);
  const lastTop = useRef(0);
  const [away, setAway] = useState(false);
  const [motion] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)"));
  const tail = items.at(-1);
  const streaming = tail?.kind === "block" && (tail.block.kind === "assistant" || tail.block.kind === "thinking") && !!tail.block.streaming;
  const live = useRef(streaming);

  const stop = useCallback(() => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
  }, []);
  const read = useCallback(() => {
    stop();
    if (mode.current === "returning") lastTop.current = scroller.current?.scrollTop ?? 0;
    mode.current = "reading";
  }, [stop]);
  const update = useCallback(
    (immediate = false) => {
      const el = scroller.current;
      if (!el) return;
      if (mode.current !== "following") return setAway(remaining(el) > 2);
      if (frame.current !== undefined && !immediate) return;
      stop();
      setAway(false);
      // Initial measurement can shrink and then grow a virtualized history
      // in a single frame. While following, pin the final measured extent.
      if (!live.current || immediate) {
        el.scrollTop = el.scrollHeight;
        lastTop.current = el.scrollTop;
        return;
      }
      let last = performance.now();
      const advance = (now: number) => {
        frame.current = undefined;
        if (mode.current !== "following") return;
        const top = el.scrollTop;
        const bottom = el.scrollHeight - el.clientHeight;
        const next = followPosition(top, lastTop.current, bottom, now - last, !motion.matches);
        if (next === null) {
          read();
          setAway(true);
          return;
        }
        if (next !== top) el.scrollTop = next;
        lastTop.current = el.scrollTop;
        last = now;
        if (next < bottom) frame.current = requestAnimationFrame(advance);
      };
      advance(last);
    },
    [motion, read, stop],
  );
  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    if (mode.current === "returning") return;
    const moved = el.scrollTop - lastTop.current;
    const atEnd = remaining(el) <= 2;
    // Don't restart the animation on its own scroll events. A shrinking
    // document clamps scrollTop at the bottom and isn't an upward gesture.
    if (mode.current === "following" && !atEnd) {
      if (!live.current && Math.abs(el.scrollHeight - el.clientHeight - lastTop.current) > 2) return update();
      if (moved < -0.5) read();
    }
    lastTop.current = el.scrollTop;
    if (moved > 0 && atEnd && mode.current === "reading") mode.current = "following";
    setAway(mode.current !== "following" && !atEnd);
  }, [read, update]);

  // ResizeObserver sees actual line wraps. Deltas within a line need no
  // synchronous layout read or scroll write.
  useLayoutEffect(() => {
    live.current = streaming;
    update(!streaming);
  }, [streaming, tail?.key, update]);
  useLayoutEffect(() => {
    const el = scroller.current!;
    const observer = new ResizeObserver(() => update());
    observer.observe(el);
    observer.observe(content.current!);
    // At the bottom a downward gesture produces no native scroll event.
    // Treat it as a request to follow, even after a collapsed detail or a jump.
    const navigate = (target: Element, down: boolean) => {
      if (down && mode.current === "following") return;
      const details = target.closest<HTMLElement>("[data-tool-output]");
      if (details && (down ? remaining(details) > 1 : details.scrollTop > 0)) return;
      if (down && remaining(el) <= 2) {
        stop();
        mode.current = "following";
        lastTop.current = el.scrollTop;
        setAway(false);
      } else if (mode.current !== "following" || el.scrollTop > 0) read();
    };
    const wheel = (event: WheelEvent) => {
      if (event.deltaY) navigate(event.target as Element, event.deltaY > 0);
    };
    const pointer = (event: PointerEvent) => {
      const target = event.target as Element;
      if (mode.current === "returning" || target === el || target.closest("button[aria-expanded],summary")) read();
    };
    const key = (event: KeyboardEvent) => {
      const target = event.target as Element;
      if (["PageDown", "End", "ArrowDown"].includes(event.key)) navigate(target, true);
      else if (["PageUp", "Home", "ArrowUp"].includes(event.key)) navigate(target, false);
      else if (["Enter", " "].includes(event.key) && target.closest("button[aria-expanded],summary")) read();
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
      lastTop.current = el.scrollTop;
      update(true);
    };
    if (motion.matches || remaining(el) > el.clientHeight * 3) return finish();
    mode.current = "returning";
    const from = el.scrollTop;
    const started = performance.now();
    const advance = (now: number) => {
      const progress = Math.max(0, Math.min(1, (now - started) / 220));
      if (motion.matches || progress === 1) return finish();
      el.scrollTop = from + (el.scrollHeight - el.clientHeight - from) * (1 - (1 - progress) ** 3);
      frame.current = requestAnimationFrame(advance);
    };
    frame.current = requestAnimationFrame(advance);
  }, [motion, stop, update]);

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
  return { away, onScroll, latest, locate, reduceMotion: motion.matches, mode };
}
