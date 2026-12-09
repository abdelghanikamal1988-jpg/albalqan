"use client";

import { useEffect, useRef } from "react";

export default function ScrollProgress() {
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const doc = document.documentElement;
    let max = 0;
    let lastMeasure = 0;

    // scrollHeight forces layout when the page is dirty — measure it at
    // most twice a second instead of on every scroll event
    const measure = () => {
      max = doc.scrollHeight - doc.clientHeight;
      lastMeasure = performance.now();
    };
    measure();

    let queued = 0;
    const update = () => {
      queued = 0;
      const bar = barRef.current;
      if (!bar) return;
      if (performance.now() - lastMeasure > 500) measure();
      const p = max > 0 ? doc.scrollTop / max : 0;
      // transform (not React state): no re-render or layout per scroll tick
      bar.style.transform = `scaleX(${p})`;
    };
    const onScroll = () => {
      if (queued) return;
      queued = requestAnimationFrame(update);
    };
    const onResize = () => {
      measure();
      update();
    };

    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      if (queued) cancelAnimationFrame(queued);
    };
  }, []);

  return (
    <div
      aria-hidden
      ref={barRef}
      className="fixed inset-x-0 top-0 z-[60] h-[3px] origin-left bg-ink"
      style={{ transform: "scaleX(0)" }}
    />
  );
}
