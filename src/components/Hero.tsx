"use client";

import { asset } from "@/lib/asset";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { heroSlides } from "@/data/site";
import { ui } from "@/data/ui";
import { useLang } from "@/components/I18nProvider";

const STAGES = heroSlides.en.length;

// The hero scrubs the source render (public/assets/hero-scrub.mp4 — the
// 1280×720 / 24 fps / 240-frame export the still sequence was taken from)
// by mapping scroll progress to the video's currentTime. The browser
// decodes video on a media thread with hardware acceleration, which
// replaces the whole fetch/createImageBitmap/LRU pipeline the 240 stills
// needed (~200 lines below became this seek block).
//
// Measured on the live network (2.7 MB/s, 40 ms latency): seek p50 17-25 ms
// once buffered, playhead lag p90 21 px at 500 px/s and 69 px at a
// 1430 px/s flick — finer than the image pipeline's 27-90 px — for 4.75 MB
// instead of 7 MB, with no CPU decode budget to miss. The still poster
// underneath paints instantly (it is the LCP image) and doubles as the
// fallback if the video never loads.
const VIDEO = "/assets/hero-scrub.mp4";
const POSTER = "/assets/hero-poster.webp";
// half a video frame (24 fps): anything closer is already on screen
const SEEK_EPS = 1 / 48;
// Never interrupt an in-flight seek: restarting every rAF starves the
// media pipeline and the viewer sees stale frames (measured). Only drop a
// seek once it has stalled this far behind the playhead (0.25 s ≈ 60 px at
// the fastest tested scroll speed).
const SEEK_RESTART = 0.25;

function pad(n: number) {
  return String(n + 1).padStart(2, "0");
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
  const videoRef = useRef<HTMLVideoElement>(null);
  const visibleRef = useRef(true);
  const barRef = useRef<HTMLDivElement>(null);
  const cueRef = useRef<HTMLDivElement>(null);
  const secTopRef = useRef(0);

  const slide = slides[index];

  // entrance
  useEffect(() => {
    const t = setTimeout(() => setReady(true), 150);
    return () => clearTimeout(t);
  }, []);

  // pause scrub work while the hero is off-screen so the rest of the page
  // scrolls without competing with the video's buffering
  useEffect(() => {
    const sec = ref.current;
    if (!sec || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        visibleRef.current = entries[0]?.isIntersecting ?? true;
      },
      { rootMargin: "25% 0px" },
    );
    io.observe(sec);
    return () => io.disconnect();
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
  // frame instead and drive the video + progress bar imperatively.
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

        // scroll progress → video time. Chain-style seeking (measured on
        // this exact file): wait for the current seek to finish, then aim
        // at the live playhead — intermediate targets are dropped instead
        // of queued, so the frame on screen is always the newest the
        // pipeline completed.
        const v = videoRef.current;
        const dur = v?.duration;
        if (v && dur && isFinite(dur)) {
          const target = p * Math.max(0, dur - 1 / 24);
          const diff = Math.abs(v.currentTime - target);
          if (diff > SEEK_EPS && (!v.seeking || diff > SEEK_RESTART)) {
            try {
              v.currentTime = target;
            } catch {
              /* element mid-teardown; the next tick retries */
            }
          }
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
        {/* media layer: poster paints instantly, the scrub video covers it
            as soon as its first frame decodes (and stays on screen as the
            fallback if the video fails to load) */}
        <div className="absolute inset-0">
          <Image
            src={asset(POSTER)}
            alt=""
            fill
            priority
            sizes="100vw"
            className="photo-tone object-cover"
            aria-hidden
          />
          <video
            ref={videoRef}
            src={asset(VIDEO)}
            poster={asset(POSTER)}
            muted
            playsInline
            preload="auto"
            disablePictureInPicture
            aria-hidden
            className="absolute inset-0 h-full w-full object-cover photo-tone"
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
