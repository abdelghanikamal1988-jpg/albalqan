"use client";

import { useEffect } from "react";
import Lenis from "lenis";

export default function SmoothScroll() {
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    if (new URLSearchParams(window.location.search).has("static")) {
      return;
    }

    // Response tuning: lerp is the share of the remaining distance covered
    // per frame, so 0.08 took ~690 ms to settle after a wheel notch (and
    // wheelMultiplier 0.65 moved only 65% of it) — the floaty lag the scroll
    // felt sluggish with. 0.15 settles in ~310 ms (measured), the soft
    // middle between that float and a 0.25 snap, and multiplier 0.85 gives
    // each notch most of its distance without the jolt of a full jump.
    const lenis = new Lenis({
      lerp: 0.15,
      wheelMultiplier: 0.85,
      touchMultiplier: 1.3,
      smoothWheel: true,
    });

    (window as unknown as { __lenis?: Lenis }).__lenis = lenis;

    let raf = 0;
    const loop = (time: number) => {
      lenis.raf(time);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest?.(
        'a[href^="#"]',
      ) as HTMLAnchorElement | null;
      if (!anchor) return;
      const hash = anchor.getAttribute("href");
      if (!hash || hash === "#") return;
      const el = document.querySelector(hash);
      if (!el) return;
      e.preventDefault();
      const offset =
        hash === "#destinations" ? window.innerHeight : -72;
      // anchor jumps match the wheel's soft-but-quick response instead of
      // the default 1.2 s glide
      lenis.scrollTo(el as HTMLElement, { offset, duration: 0.9 });
    };

    document.addEventListener("click", onClick);

    return () => {
      document.removeEventListener("click", onClick);
      cancelAnimationFrame(raf);
      lenis.destroy();
      delete (window as unknown as { __lenis?: Lenis }).__lenis;
    };
  }, []);

  return null;
}
