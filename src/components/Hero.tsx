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
// instead of 7 MB, with no CPU decode budget to miss. (At the original
// 120vh pace; the scrub now runs at 360vh per stage with a continuous
// breathing speed curve — see easeStage below.) The still poster
// underneath paints instantly (it is the LCP image) and doubles as the
// fallback if the video never loads.
const VIDEO = "/assets/hero-scrub.mp4";
const POSTER = "/assets/hero-poster.webp";
// half a video frame (24 fps): anything closer is already on screen
const SEEK_EPS = 1 / 48;
// Never interrupt an in-flight seek: restarting every rAF starves the
// media pipeline and the viewer sees stale frames (measured on Chrome).
// But WebKit ships bugs where "seeked" never fires and `seeking` sticks
// true forever (WebKit bug 164017), so a seek silent for this long is
// presumed dead and gets re-aimed at the live playhead.
const SEEK_TIMEOUT = 700;
// iOS Safari refuses currentTime seeks on a video that has never played:
// the assignment is dropped, `seeking` sticks and the frame never moves
// (videojs#9018 — still open on iOS 26; vimeo/player#608: "does nothing
// until you have played the video once"). Touch devices get a one-shot
// play/pause kick after metadata — see kickPlayback below.
const COARSE =
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse)").matches;

function pad(n: number) {
  return String(n + 1).padStart(2, "0");
}

// The scrub runs at a third of the original pace — 360vh of scroll per
// stage instead of 120vh — so each scene holds long before the next one
// arrives (user requests: "slower", then "slower again").
function scrubDist(vh: number) {
  return (STAGES - 1) * 3.6 * vh;
}

// Dynamic but continuous: the playhead "breathes" — it accelerates through
// the middle of every scene and eases off towards the stage boundaries
// without ever stopping there. The first version was a true ease-in-out,
// whose velocity hits zero at each boundary; that read as the video
// "cutting" (user feedback), so the curve is now speed-modulated instead:
//   speed(p) = 1 - A·cos(2π·STAGES·p)   → integrated,
//   pe = p - A·sin(2π·STAGES·p) / (2π·STAGES)
// A < 1 keeps the derivative strictly positive (0.4× to 1.6× average
// speed), stage boundaries still map to stage boundaries so the nav
// buttons' mid-stage targets land mid-scene, and mid-stage points are
// unchanged.
const EASE_AMPLITUDE = 0.6;

function easeStage(p: number) {
  const x = Math.min(Math.max(p, 0), 1);
  return (
    x -
    (EASE_AMPLITUDE / (2 * Math.PI * STAGES)) *
      Math.sin(2 * Math.PI * STAGES * x)
  );
}

// The three copy lines of one stage — rendered twice during a change:
// once inside the incoming layer (hero-in) and once, aria-hidden, inside
// the outgoing .hero-leaving layer (hero-out). The inline delays are the
// shared stagger for both directions.
function SlideBody({ slide }: { slide: (typeof heroSlides)["en"][number] }) {
  return (
    <>
      <p
        className="hero-anim text-[11px] font-medium uppercase tracking-[0.4em] text-white/70"
        style={{ animationDelay: "0ms" }}
      >
        {slide.tag}
      </p>

      <h1
        className="hero-anim mt-5 font-display text-[38px] leading-[1.05] tracking-tight text-white sm:text-6xl lg:text-[76px]"
        style={{ animationDelay: "160ms" }}
      >
        {slide.title}
      </h1>

      <p
        className="hero-anim mt-6 max-w-[520px] text-[13px] font-light leading-relaxed text-white/75 md:text-[14px]"
        style={{ animationDelay: "340ms" }}
      >
        {slide.subtitle}
      </p>
    </>
  );
}

export default function Hero() {
  const lang = useLang();
  const slides = heroSlides[lang];
  const [ready, setReady] = useState(false);
  const [index, setIndex] = useState(0);
  // the stage that just left — kept mounted for its exit animation
  const [leaving, setLeaving] = useState<number | null>(null);
  const stageRef = useRef(0);
  const leaveTimerRef = useRef<number | undefined>(undefined);
  const ref = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const visibleRef = useRef(true);
  const barRef = useRef<HTMLDivElement>(null);
  const cueRef = useRef<HTMLDivElement>(null);
  const secTopRef = useRef(0);
  const seekStartRef = useRef(0);
  const kickRef = useRef(false);
  const playedRef = useRef(false);
  const diagRef = useRef<HTMLDivElement>(null);
  const [diag, setDiag] = useState(false);

  const slide = slides[index];

  // iOS Safari will not decode or seek a video before a real user
  // interaction (serokell/scroll-scrub-video unlocks on the first touch),
  // and a seek issued before playback has started poisons the pipeline:
  // currentTime sticks, `seeking` stays true and timeupdate stops
  // (videojs#9018, open on iOS 26). So attempt a muted play/pause after
  // metadata, retry it inside the first touch/click if that was refused,
  // and gate every scrub seek on `playedRef` on coarse pointers — until
  // playback has started once, the poster is what's shown.
  const kickPlayback = () => {
    const v = videoRef.current;
    if (!v || kickRef.current || playedRef.current || !COARSE) return;
    kickRef.current = true;
    const attempt = () => {
      v.muted = true;
      v.setAttribute("muted", "");
      v.playsInline = true;
      v.play()
        .then(() => {
          v.pause();
          playedRef.current = true;
          seekStartRef.current = performance.now();
        })
        .catch(() => {
          // refused (no user activation yet): re-arm for the first touch
          kickRef.current = false;
        });
    };
    if (v.readyState >= 1) attempt();
    else v.addEventListener("loadedmetadata", attempt, { once: true });
  };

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
        const on = entries[0]?.isIntersecting ?? true;
        visibleRef.current = on;
        if (on) kickPlayback();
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
    // touch devices: arm the iOS play/pause kick as soon as we know the
    // layout (no need to wait for the hero to scroll into view)
    if (COARSE) kickPlayback();
    window.addEventListener("resize", measure);
    if (document.fonts?.ready) {
      document.fonts.ready.then(measure).catch(() => undefined);
    }
    return () => window.removeEventListener("resize", measure);
  }, []);

  // retry the unlock inside the first real gesture if metadata alone was
  // not enough to be allowed to play
  useEffect(() => {
    if (!COARSE) return;
    const unlock = () => {
      kickPlayback();
    };
    window.addEventListener("touchstart", unlock, { passive: true });
    window.addEventListener("click", unlock);
    return () => {
      window.removeEventListener("touchstart", unlock);
      window.removeEventListener("click", unlock);
    };
  }, []);

  // ?vidiag=1 — an on-screen readout (video state + last seek) so a phone
  // can report exactly what the scrub is doing in one screenshot
  useEffect(() => {
    if (!diag) {
      if (new URLSearchParams(window.location.search).has("vidiag")) {
        // deferred: an effect must not set state synchronously — the
        // readout mounts on the next tick instead, same result
        const id = window.setTimeout(() => setDiag(true), 0);
        return () => window.clearTimeout(id);
      }
      return;
    }
    const el = diagRef.current;
    if (!el) return;
    const tick = () => {
      const v = videoRef.current;
      el.textContent = v
        ? `rs=${v.readyState} seek=${v.seeking ? 1 : 0} t=${v.currentTime.toFixed(
            2,
          )} buf=${v.buffered.length ? v.buffered.end(v.buffered.length - 1).toFixed(2) : 0} kick=${kickRef.current ? 1 : 0} played=${playedRef.current ? 1 : 0} age=${Math.round(
            performance.now() - seekStartRef.current,
          )}ms muted=${v.muted ? 1 : 0}`
        : "no video";
      setTimeout(tick, 300);
    };
    tick();
  }, [diag]);

  // rAF-driven scrub: scroll events coalesce during programmatic/Lenis
  // scrolling (2 events per 442px observed), so read live geometry every
  // frame instead and drive the video + progress bar imperatively.
  // The scrub finishes at (STAGES-1)*360vh while the section stays pinned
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
        const pe = easeStage(p);

        // scroll progress → video time. Chain-style seeking (measured on
        // this exact file): wait for the current seek to finish, then aim
        // at the live playhead — intermediate targets are dropped instead
        // of queued, so the frame on screen is always the newest the
        // pipeline completed.
        const v = videoRef.current;
        const dur = v?.duration;
        // iOS gate: no seek until playback has started once — an early seek
        // is the one that wedges Safari's media pipeline (videojs#9018)
        if (v && dur && isFinite(dur) && !(COARSE && !playedRef.current)) {
          const target = pe * Math.max(0, dur - 1 / 24);
          const diff = Math.abs(v.currentTime - target);
          const stale = performance.now() - seekStartRef.current;
          if (diff > SEEK_EPS) {
            // kick a touch device that has never played (iOS drops seeks
            // until then), never interrupt a healthy in-flight seek, and
            // rescue one whose completion event never arrived
            const dead = stale > SEEK_TIMEOUT;
            if (!v.seeking || dead) {
              try {
                v.currentTime = target;
                seekStartRef.current = performance.now();
              } catch {
                /* element mid-teardown; the next tick retries */
              }
            }
          }
        }

        const stage = Math.min(STAGES - 1, Math.floor(pe * STAGES));
        if (stage !== stageRef.current) {
          const old = stageRef.current;
          stageRef.current = stage;
          setIndex(stage);
          // hold the outgoing copy mounted so it can play hero-out behind
          // the incoming hero-in instead of vanishing on the spot
          setLeaving(old);
          window.clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = window.setTimeout(
            () => setLeaving(null),
            1400,
          );
        }
        // transform instead of width: width invalidated layout every frame,
        // which made the next geometry read force a full-page reflow
        const bar = barRef.current;
        if (bar) bar.style.transform = `scaleX(${pe.toFixed(4)})`;
        const cue = cueRef.current;
        if (cue) cue.style.opacity = p > 0.06 ? "0" : "1";
      }
      tick = requestAnimationFrame(loop);
    };
    tick = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(tick);
      window.clearTimeout(leaveTimerRef.current);
    };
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
      style={{ height: `calc(100vh + ${STAGES - 1} * 360vh + 100vh)` }}
    >
      <div className="sticky top-0 h-screen overflow-hidden">
        {diag && (
          <div
            ref={diagRef}
            aria-hidden
            className="absolute left-2 top-2 z-50 bg-black/85 px-2 py-1 font-mono text-[11px] leading-relaxed text-lime-300"
          />
        )}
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
          key={index}
          aria-hidden
          className="hero-ghost pointer-events-none absolute right-10 top-24 hidden select-none font-display text-[150px] leading-none text-white/[0.06] lg:block"
        >
          {pad(index)}
        </span>

        {/* content layer */}
        <div className="relative z-10 mx-auto flex h-full max-w-[1440px] items-center px-5 md:px-10">
          <div className="relative max-w-[680px] will-change-transform">
            {leaving !== null && (
              <div
                key={`out-${leaving}`}
                aria-hidden
                className="hero-leaving pointer-events-none absolute inset-x-0 top-0"
              >
                <SlideBody slide={slides[leaving]} />
              </div>
            )}
            <div key={`in-${index}`} className={ready ? "is-hero-ready" : ""}>
              <SlideBody slide={slide} />
            </div>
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
