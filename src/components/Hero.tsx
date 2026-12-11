"use client";

import { asset } from "@/lib/asset";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { heroSlides } from "@/data/site";
import { ui } from "@/data/ui";
import { useLang } from "@/components/I18nProvider";

const STAGES = heroSlides.en.length;
// The scrub sequence: all 240 frames of the source render, at the source's
// true 1280×720 resolution (the old 2560×1440 JPEGs were a 2× upscale of
// that — measured 45–49 dB round-trip PSNR, i.e. no real detail above 720p)
// and encoded as WebP instead of JPEG: 30 KB per frame vs 61 KB at the same
// quality. The full sequence is 7 MB (it was 27.3 MB as upscaled JPEG), so
// the scrub keeps its original fine 9 px steps while the network delivers
// ~2× more frames per second and the CPU decodes the same picture for half
// the bytes.
const FRAME_COUNT = 240;
const LOAD_CONCURRENCY = 10;
// touch devices get a smaller pipeline: fewer decodes in flight and a
// tighter bitmap cache (each 1280×720 frame is ~3.7 MB once decoded)
const COARSE =
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse)").matches;
// frames decoded around the scrub playhead; decoding runs off the main
// thread (createImageBitmap), so a small window keeps memory bounded.
// Frame units scale with the sequence: ±6 frames here is the same ~54 px
// of scroll that ±3 frames were at half the frame count.
const DECODE_AHEAD = COARSE ? 3 : 6;
const FETCH_AHEAD = 10;
// bounded decode queue: at most this many createImageBitmap calls run at
// once (unbounded decode saturated the CPU and starved the main thread).
// Measured on a 4-core laptop: WebP 1280×720 decodes in ~16 ms alone and
// ~9 ms each with six in flight (~100 fps aggregate), so six slots keep the
// canvas within a frame of the playhead at any realistic scroll speed.
const DECODE_CONCURRENCY = COARSE ? 3 : 6;
// a queued/in-flight frame farther than this from the playhead is stale:
// the scrub already passed it, so decoding it would only evict useful
// frames (~180 px of scroll, the same reach as before the frame count
// doubled)
const DECODE_STALE = 20;
// decoded frames cost ~3.7 MB each once rasterized: keep a tight LRU,
// smaller on touch devices
const BITMAP_LIMIT = COARSE ? 7 : 14;

type FrameSrc = ImageBitmap | HTMLImageElement;

// Closing an ImageBitmap tears down its GPU backing on the main thread
// (~5–15 ms each, measured 277 ms total during a 10 s scroll). During a
// scrub we evict constantly, so close() is deferred to idle time and
// flushed in one batch instead of spiking the frame the scroll is using.
let closeQueue: ImageBitmap[] = [];
let closeScheduled = false;
const CLOSE_FLUSH_AT = 12;

function flushCloseQueue() {
  closeScheduled = false;
  const q = closeQueue;
  closeQueue = [];
  for (const b of q) b.close();
}

function scheduleCloseFlush() {
  if (closeScheduled) return;
  closeScheduled = true;
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(() => flushCloseQueue(), { timeout: 1500 });
  } else {
    setTimeout(flushCloseQueue, 400);
  }
}

function releaseSrc(v: FrameSrc) {
  if ("close" in v) {
    closeQueue.push(v);
    // never let deferred teardown pile up past the LRU size
    if (closeQueue.length >= CLOSE_FLUSH_AT) flushCloseQueue();
    else scheduleCloseFlush();
  }
}

function pad(n: number) {
  return String(n + 1).padStart(2, "0");
}

function frameSrc(i: number) {
  return asset(`/assets/frames/f${String(i).padStart(3, "0")}.webp`);
}

function scrubDist(vh: number) {
  return (STAGES - 1) * 1.2 * vh;
}

export default function Hero() {
  const lang = useLang();
  const slides = heroSlides[lang];
  const [ready, setReady] = useState(false);
  const [index, setIndex] = useState(0);
  const ref = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const blobsRef = useRef<(Blob | null)[]>([]);
  const startedRef = useRef<boolean[]>([]);
  const activeRef = useRef(0);
  const centerRef = useRef(0);
  const visibleRef = useRef(true);
  const wantIdx = useRef(0);
  const rafRef = useRef(0);
  const barRef = useRef<HTMLDivElement>(null);
  const cueRef = useRef<HTMLDivElement>(null);
  const bmpRef = useRef<Map<number, FrameSrc>>(new Map());
  const inflightRef = useRef<Set<number>>(new Set());
  const pendingRef = useRef<Set<number>>(new Set());
  const activeDecRef = useRef(0);
  const secTopRef = useRef(0);

  const slide = slides[index];

  const scheduleDraw = () => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  };

  const draw = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const cache = bmpRef.current;
    if (cache.size === 0) return;

    // nearest already-decoded frame to the playhead. Never draw an
    // undecoded frame here: that forced a synchronous main-thread decode
    // (100ms+) inside the frame and was the source of the scroll jank.
    const target = wantIdx.current;
    let bestIdx = -1;
    let bestD = Infinity;
    for (const k of cache.keys()) {
      const d = Math.abs(k - target);
      if (d < bestD) {
        bestD = d;
        bestIdx = k;
      }
      if (d === 0) break;
    }
    if (bestIdx < 0) return;
    const src = cache.get(bestIdx);
    if (!src) return;
    if ("closed" in src && src.closed) return;

    const cw = canvas.width;
    const ch = canvas.height;
    if (cw === 0 || ch === 0) return;
    const vw = ("naturalWidth" in src ? src.naturalWidth : src.width) || 1280;
    const vh = ("naturalWidth" in src ? src.naturalHeight : src.height) || 720;
    const scale = Math.max(cw / vw, ch / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    ctx.drawImage(src, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  };

  // Decode a frame off the main thread. createImageBitmap from a *blob*
  // runs the image decode on a worker; from an <img> element it decodes
  // synchronously on the main thread, which
  // is exactly the jank we are removing. Results live in a small LRU.
  //
  // Requests go through a small priority queue instead of firing
  // immediately: the playhead frame wins, frames the scrub already passed
  // are dropped, and at most DECODE_CONCURRENCY decodes run at once so the
  // decode workers never starve the main thread.
  const decodeFrame = (i: number) => {
    const cache = bmpRef.current;
    if (cache.has(i) || inflightRef.current.has(i)) return;
    if (!blobsRef.current[i]) return;
    pendingRef.current.add(i);
    drainDecode();
  };

  const drainDecode = () => {
    while (activeDecRef.current < DECODE_CONCURRENCY && pendingRef.current.size) {
      // closest pending frame to the playhead wins
      const target = wantIdx.current;
      let best = -1;
      let bestD = Infinity;
      for (const i of pendingRef.current) {
        const d = Math.abs(i - target);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      if (best === -1) break;
      pendingRef.current.delete(best);
      // stale request: the scrub moved on — skip the decode entirely
      if (bestD > DECODE_STALE) continue;
      const blob = blobsRef.current[best];
      if (!blob) continue;

      inflightRef.current.add(best);
      activeDecRef.current++;
      const done = (src: FrameSrc) => {
        activeDecRef.current = Math.max(0, activeDecRef.current - 1);
        // false → this decode outlived a cleanup; don't leak the bitmap
        if (!inflightRef.current.delete(best)) {
          releaseSrc(src);
          drainDecode();
          return;
        }
        const idx = best;
        const cacheNow = bmpRef.current;
        const prev = cacheNow.get(idx);
        if (prev && prev !== src) releaseSrc(prev);
        cacheNow.set(idx, src);
        while (cacheNow.size > BITMAP_LIMIT) {
          const oldest = cacheNow.keys().next().value;
          if (oldest === undefined || oldest === idx) break;
          // never evict the frame the playhead is currently showing —
          // rotate it to the end of the LRU instead so something else goes
          if (oldest === wantIdx.current) {
            const shown = cacheNow.get(oldest);
            cacheNow.delete(oldest);
            if (shown) cacheNow.set(oldest, shown);
            continue;
          }
          const evicted = cacheNow.get(oldest);
          if (evicted) releaseSrc(evicted);
          cacheNow.delete(oldest);
        }
        // redraw whenever a frame lands: draw() picks the nearest decoded
        // frame, so the hero updates continuously instead of freezing
        // until the exact playhead frame happens to finish
        draw();
        drainDecode();
      };
      const fail = () => {
        activeDecRef.current = Math.max(0, activeDecRef.current - 1);
        inflightRef.current.delete(best);
        drainDecode();
      };

      if (typeof createImageBitmap === "function") {
        createImageBitmap(blob).then(done).catch(fail);
      } else {
        // very old browsers: decode through an element (main thread, best effort)
        const url = URL.createObjectURL(blob);
        const im = new window.Image();
        im.onload = () => {
          URL.revokeObjectURL(url);
          done(im);
        };
        im.onerror = () => {
          URL.revokeObjectURL(url);
          fail();
        };
        im.src = url;
      }
    }
  };

  // Load frames nearest-first with bounded concurrency: the full sequence is
  // 7 MB, so firing every request at once starves the rest of the page.
  // Priority follows the scrub playhead, and loading pauses off-screen.
  // Frames are fetched as blobs — the blob is what lets createImageBitmap
  // decode off the main thread later.
  const pump = () => {
    if (!visibleRef.current) return;
    const blobs = blobsRef.current;
    const started = startedRef.current;
    if (blobs.length === 0 || started.length !== blobs.length) return;
    while (activeRef.current < LOAD_CONCURRENCY) {
      const center = centerRef.current;
      let best = -1;
      let bestD = Infinity;
      for (let i = 0; i < started.length; i++) {
        if (started[i]) continue;
        const d = Math.abs(i - center);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      if (best === -1) return;
      started[best] = true;
      activeRef.current++;
      const priority = bestD <= FETCH_AHEAD ? "high" : "low";
      const opts: RequestInit & { priority?: "high" | "low" } = { priority };
      fetch(frameSrc(best), opts)
        .then((res) =>
          res.ok ? res.blob() : Promise.reject(new Error(String(res.status))),
        )
        .then((blob) => {
          blobs[best] = blob;
          if (Math.abs(best - wantIdx.current) <= DECODE_AHEAD) {
            decodeFrame(best);
          }
        })
        .catch(() => undefined)
        .then(() => {
          activeRef.current = Math.max(0, activeRef.current - 1);
          pump();
        });
    }
  };

  // entrance
  useEffect(() => {
    const t = setTimeout(() => setReady(true), 150);
    return () => clearTimeout(t);
  }, []);

  // fetch the frame sequence on demand; redraw instantly when the wanted
  // frame finishes decoding
  useEffect(() => {
    const blobs: (Blob | null)[] = new Array(FRAME_COUNT).fill(null);
    blobsRef.current = blobs;
    startedRef.current = new Array(FRAME_COUNT).fill(false);
    activeRef.current = 0;
    centerRef.current = 0;
    pump();
    return () => {
      for (const v of bmpRef.current.values()) releaseSrc(v);
      bmpRef.current.clear();
      inflightRef.current.clear();
      pendingRef.current.clear();
      activeDecRef.current = 0;
      blobsRef.current = [];
      // unmounting: don't wait for idle to free the GPU backing
      flushCloseQueue();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // pause frame loading + scrub work while the hero is off-screen so the rest
  // of the page scrolls without competing with the frame sequence
  useEffect(() => {
    const sec = ref.current;
    if (!sec || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries[0]?.isIntersecting ?? true;
        visibleRef.current = visible;
        if (visible) pump();
      },
      { rootMargin: "25% 0px" },
    );
    io.observe(sec);
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // canvas backing store follows viewport size / dpr. Capped at 1.5 so the
  // canvas never rasterizes more pixels than the source frames provide
  // (dpr 2 asked for a 2880×1800 upscale of 2560×1440 frames).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      const widthChanged = canvas.width !== w;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      if (widthChanged) {
        // cached frames were rasterized for the old width — re-decode
        for (const v of bmpRef.current.values()) releaseSrc(v);
        bmpRef.current.clear();
        decodeFrame(wantIdx.current);
      }
      scheduleDraw();
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // cache the section's document offset: the scrub loop then reads only
  // scrollY per frame instead of getBoundingClientRect, which forced a
  // synchronous layout of the whole page on every frame
  useEffect(() => {
    const measure = () => {
      const sec = ref.current;
      if (sec) {
        secTopRef.current = sec.getBoundingClientRect().top + window.scrollY;
      }
    };
    measure();
    window.addEventListener("resize", measure);
    if (document.fonts?.ready) {
      document.fonts.ready.then(measure).catch(() => undefined);
    }
    return () => window.removeEventListener("resize", measure);
  }, []);

  // rAF-driven scrub: scroll events coalesce during programmatic/Lenis
  // scrolling (2 events per 442px observed), so read live geometry every
  // frame instead and redraw + drive the progress bar imperatively.
  // The scrub finishes at (STAGES-1)*120vh while the section stays pinned
  // for one extra viewport — the Destinations section then rises over the
  // frozen hero during that hold window.
  useEffect(() => {
    let tick = 0;
    const loop = () => {
      const sec = ref.current;
      if (sec && visibleRef.current) {
        const scrub = scrubDist(window.innerHeight);
        const top = secTopRef.current - window.scrollY;
        const p = Math.min(Math.max(-top / scrub, 0), 1);
        const idx = Math.min(
          FRAME_COUNT - 1,
          Math.max(0, Math.round(p * (FRAME_COUNT - 1))),
        );
        if (idx !== wantIdx.current) {
          wantIdx.current = idx;
          centerRef.current = idx;
          // show the nearest already-decoded frame immediately — the hero
          // must never wait for an exact-match decode to repaint (that
          // freeze-then-jump was the visible stutter)
          draw();
          // decode the playhead frame plus a small window around it (off the
          // main thread, through the bounded queue)
          decodeFrame(idx);
          for (
            let j = idx + 1;
            j <= Math.min(idx + DECODE_AHEAD, FRAME_COUNT - 1);
            j++
          ) {
            decodeFrame(j);
          }
          for (
            let j = idx - 1;
            j >= Math.max(idx - DECODE_AHEAD, 0);
            j--
          ) {
            decodeFrame(j);
          }
          pump();
        }
        const stage = Math.min(STAGES - 1, Math.floor(p * STAGES));
        setIndex((prev) => (prev === stage ? prev : stage));
        // transform instead of width: width invalidated layout every frame,
        // which made the next geometry read force a full-page reflow
        const bar = barRef.current;
        if (bar) bar.style.transform = `scaleX(${p.toFixed(4)})`;
        const cue = cueRef.current;
        if (cue) cue.style.opacity = p > 0.06 ? "0" : "1";
      }
      tick = requestAnimationFrame(loop);
    };
    tick = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(tick);
  }, []);

  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const goTo = (target: number) => {
    const i = Math.min(Math.max(target, 0), STAGES - 1);
    const sec = ref.current;
    if (!sec) return;
    const scrub = scrubDist(window.innerHeight);
    if (scrub <= 0) return;
    const secTop = sec.getBoundingClientRect().top + window.scrollY;
    const y = secTop + ((i + 0.5) / STAGES) * scrub;
    const lenis = (
      window as unknown as {
        __lenis?: { scrollTo: (y: number, o?: object) => void };
      }
    ).__lenis;
    if (lenis) lenis.scrollTo(y, { duration: 0.9 });
    else window.scrollTo({ top: y, behavior: "smooth" });
  };

  return (
    <section
      ref={ref}
      id="top"
      aria-roledescription="carousel"
      aria-label="AL BALQAN services"
      className="relative z-10 bg-ink"
      style={{ height: `calc(100vh + ${STAGES - 1} * 120vh + 100vh)` }}
    >
      <div className="sticky top-0 h-screen overflow-hidden">
        {/* media layer */}
        <div className="absolute inset-0">
          <Image
            src={frameSrc(0)}
            alt=""
            fill
            priority
            sizes="100vw"
            className="photo-tone object-cover"
            aria-hidden
          />
          <canvas
            ref={canvasRef}
            aria-hidden
            className="absolute inset-0 h-full w-full photo-tone"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-black/70 via-black/35 to-black/10" />
          <div className="absolute inset-x-0 bottom-0 h-48 bg-gradient-to-t from-black/60 to-transparent" />
        </div>

        {/* ghost index */}
        <span
          aria-hidden
          className="pointer-events-none absolute right-10 top-24 hidden select-none font-display text-[150px] leading-none text-white/[0.06] lg:block"
        >
          {pad(index)}
        </span>

        {/* content layer */}
        <div className="relative z-10 mx-auto flex h-full max-w-[1440px] items-center px-5 md:px-10">
          <div
            className={`max-w-[680px] will-change-transform ${ready ? `is-hero-ready hero-v${index}` : ""}`}
            key={index}
          >
            <p
              className="hero-anim text-[11px] font-medium uppercase tracking-[0.4em] text-white/70"
              style={{ animationDelay: "0ms" }}
            >
              {slide.tag}
            </p>

            <h1
              className="hero-anim mt-5 font-display text-[38px] leading-[1.05] tracking-tight text-white sm:text-6xl lg:text-[76px]"
              style={{ animationDelay: "120ms" }}
            >
              {slide.title}
            </h1>

            <p
              className="hero-anim mt-6 max-w-[520px] text-[13px] font-light leading-relaxed text-white/75 md:text-[14px]"
              style={{ animationDelay: "260ms" }}
            >
              {slide.subtitle}
            </p>
          </div>
        </div>

        {/* right service nav */}
        <nav
          aria-label="Services"
          className="absolute right-10 top-1/2 z-10 hidden -translate-y-1/2 lg:block"
        >
          {slides.map((s, i) => {
            const isActive = i === index;
            return (
              <button
                key={i}
                type="button"
                aria-current={isActive}
                onClick={() => goTo(i)}
                className="group flex w-full items-center justify-end gap-4 py-3.5"
              >
                <span
                  className={`text-[12px] uppercase tracking-[0.28em] transition-colors duration-500 ${
                    isActive
                      ? "text-white"
                      : "text-white/40 group-hover:text-white/75"
                  }`}
                >
                  {s.title.replace(/\.$/, "")}
                </span>
                <span
                  className={`block h-px transition-all duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                    isActive
                      ? "w-14 bg-white"
                      : "w-7 bg-white/30 group-hover:bg-white/60"
                  }`}
                />
                <span
                  className={`text-[10px] tabular-nums tracking-[0.2em] transition-colors duration-500 ${
                    isActive ? "text-white/80" : "text-white/30"
                  }`}
                >
                  {pad(i)}
                </span>
              </button>
            );
          })}
        </nav>

        {/* bottom bar */}
        <div className="absolute inset-x-0 bottom-0 z-10">
          <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-6 px-5 pb-5 md:px-10 md:pb-6">
            {/* mobile dots */}
            <div className="flex items-center gap-2.5 md:hidden" role="tablist">
              {slides.map((s, i) => (
                <button
                  key={i}
                  type="button"
                  role="tab"
                  aria-label={s.title}
                  aria-selected={i === index}
                  onClick={() => goTo(i)}
                  className="group p-2"
                >
                  <span
                    className={`block h-1.5 rounded-full transition-all duration-300 ${
                      i === index
                        ? "w-6 bg-white"
                        : "w-1.5 bg-white/35 group-hover:bg-white/75"
                    }`}
                  />
                </button>
              ))}
            </div>

            {/* desktop scroll cue */}
            <div
              ref={cueRef}
              className="hidden items-center gap-3 opacity-100 transition-opacity duration-500 md:flex"
              aria-hidden
            >
              <span className="relative block h-8 w-px overflow-hidden bg-white/25">
                <span className="scroll-dot absolute left-0 top-0 block h-1.5 w-px bg-white" />
              </span>
              <span className="text-[10px] font-medium uppercase tracking-[0.3em] text-white/60">
                {ui[lang].scroll}
              </span>
            </div>
          </div>

          {/* scroll progress line */}
          <div className="h-[2px] w-full bg-white/15">
            <div
              ref={barRef}
              className="hero-bar h-full w-full bg-white"
              style={{ transform: "scaleX(0)" }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
