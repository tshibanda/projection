"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { useParams } from "next/navigation";
import { BackgroundSource, Point, Show, Slide, defaultStyle } from "@/lib/types";
import { getShow, newSlide, saveShow } from "@/lib/store";
import { loadMediaBlob, removeMediaBlob, storeMediaBlob } from "@/lib/mediaDb";
import { pushLiveState } from "@/lib/liveSync";
import { splitTextToFitDom } from "@/lib/domTextFit";
import ProjectionCanvas from "@/components/ProjectionCanvas";
import SlideList from "@/components/SlideList";
import VerseSearch from "@/components/VerseSearch";
import WorshipToolsSync from "@/components/WorshipToolsSync";
import StylePanel from "@/components/StylePanel";
import BackgroundPicker from "@/components/BackgroundPicker";

export default function StudioShowPage() {
  const params = useParams<{ showId: string }>();
  const showId = params.showId;

  const [show, setShow] = useState<Show | null | undefined>(undefined);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [blackout, setBlackout] = useState(true);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [savedTick, setSavedTick] = useState(0);
  const [dragStyle, setDragStyle] = useState<Partial<Show["style"]> | null>(null);
  const previewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const loaded = getShow(showId);
    if (loaded) {
      const isImage = loaded.background.type === "imageFile" || loaded.background.type === "imageUrl";
      if (isImage && !loaded.style.transparentBg) {
        // An earlier build force-disabled this the moment an image was
        // picked, which also flipped the live page's background to solid
        // black and blocked genuine PNG transparency. Restore it once —
        // images render regardless of this flag, so nothing is hidden.
        loaded.style.transparentBg = true;
        saveShow(loaded);
      }
    }
    setShow(loaded ?? null);
  }, [showId]);

  const persist = useCallback((next: Show) => {
    saveShow(next);
    setShow({ ...next });
    setSavedTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;

    async function loadMedia() {
      if (!show) return;
      if (show.background.type === "videoFile" || show.background.type === "imageFile") {
        const blob = await loadMediaBlob(show.id);
        if (blob && !cancelled) {
          objectUrl = URL.createObjectURL(blob);
          setMediaUrl(objectUrl);
        } else if (!cancelled) {
          setMediaUrl(null);
        }
      } else if (show.background.type === "videoUrl" || show.background.type === "imageUrl") {
        setMediaUrl(show.background.url);
      } else {
        setMediaUrl(null);
      }
    }
    loadMedia();

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [show?.id, show?.background]);

  useEffect(() => {
    if (!show) return;
    pushLiveState(show.id, { show, slideIndex: activeIndex, blackout });
  }, [show, activeIndex, blackout]);

  const activeSlide = useMemo(
    () => (show && activeIndex >= 0 ? (show.slides[activeIndex] ?? null) : null),
    [show, activeIndex]
  );

  // Nothing selected (a fresh mount, an empty déroulé, or the active
  // slide having just been deleted) has nothing to project — force
  // blackout so the live output/render never shows stale or unintended
  // content.
  useEffect(() => {
    if (show && !activeSlide) setBlackout(true);
  }, [show, activeSlide]);

  const goTo = useCallback(
    (index: number) => {
      if (!show) return;
      const clamped = Math.max(0, Math.min(index, show.slides.length - 1));
      setActiveIndex(clamped);
      setBlackout(false);
      // No window to open/focus here anymore — the effect below (keyed on
      // show/activeIndex/blackout) already pushes this to the render
      // pipeline (VerseFlowLIVERender.png) on every change.
    },
    [show]
  );

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (["INPUT", "TEXTAREA"].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === " ") {
        e.preventDefault();
        goTo(activeIndex + 1);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        goTo(activeIndex - 1);
      } else if (e.key === "Escape" || e.key.toLowerCase() === "b") {
        setBlackout((b) => !b);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIndex, goTo]);

  // Breaks `text` into chunks that each fit the current verse box (fixed
  // width/height, per the style) into additional déroulé slides — the
  // zone and the text's own formatting (font size) never change; only
  // how much text occupies each slide does. Measures with a real, hidden
  // DOM element using the studio preview's actual rendered size and the
  // exact font/weight/style the verse box renders with, so a slide's
  // text never silently overflows its zone.
  const splitLongText = useCallback(
    (text: string): string[] => {
      const el = previewRef.current;
      if (!show || !el) return [text];
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return [text];
      const style = show.style;
      const fontSizePx = (style.fontSize / 100) * rect.width;
      const fontFamily =
        style.fontFamily === "custom" && style.customFontName
          ? `"${style.customFontName}"`
          : style.fontFamily === "serif"
            ? '"Georgia", "Times New Roman", serif'
            : '"Inter", system-ui, sans-serif';
      const fontWeight = style.fontFamily === "sans" ? "600" : "normal";
      const fontStyle = style.fontFamily === "serif" ? "italic" : "normal";
      const maxWidthPx = rect.width * ((style.verseBoxWidth ?? defaultStyle.verseBoxWidth) / 100);
      const maxHeightPx = rect.height * ((style.verseBoxHeight ?? defaultStyle.verseBoxHeight) / 100);
      const chunks: string[] = [];
      let remaining = text.trim();
      let guard = 0;
      while (remaining && guard < 20) {
        guard++;
        const { fitting, rest } = splitTextToFitDom(remaining, {
          maxWidthPx,
          maxHeightPx,
          fontSizePx,
          fontFamily,
          fontWeight,
          fontStyle,
          lineHeight: 1.25,
        });
        chunks.push(fitting);
        remaining = rest;
      }
      return chunks.length > 0 ? chunks : [text];
    },
    [show?.style]
  );

  // Projects a verse straight from search: adds it to the déroulé — split
  // across multiple slides first if it doesn't fit as one, exactly like
  // any other overflowing verse (never shrunk, never clipped) — then
  // jumps live to the first of the newly-added slides immediately.
  const projectLive = useCallback(
    (reference: string, text: string, version: string) => {
      if (!show) return;
      const chunks = splitLongText(text);
      const insertIndex = show.slides.length;
      const newSlides = chunks.map((chunk) => newSlide(reference, chunk, version));
      persist({ ...show, slides: [...show.slides, ...newSlides] });
      setActiveIndex(insertIndex);
      setBlackout(false);
    },
    [show, splitLongText, persist]
  );

  // Re-checks every slide's fit whenever something that affects how much
  // text fits in the verse box changes (font size/family, box dimensions),
  // not just when a slide's text itself is edited — resizing the box or
  // bumping the font size can turn a previously-fitting verse into an
  // overflowing one. Any slide that no longer fits is split in place, with
  // the overflow flowing into new continuation slide(s) right after it.
  useEffect(() => {
    if (!show) return;
    let changed = false;
    const nextSlides: Slide[] = [];
    for (const s of show.slides) {
      const chunks = splitLongText(s.text);
      if (chunks.length <= 1) {
        nextSlides.push(s);
      } else {
        changed = true;
        chunks.forEach((chunk, i) => {
          nextSlides.push(i === 0 ? { ...s, text: chunk } : newSlide(s.reference, chunk, s.version));
        });
      }
    }
    if (changed) {
      persist({ ...show, slides: nextSlides });
    }
    // splitLongText's own identity already changes whenever show.style
    // changes (font, box size, ...), which is every case that can affect
    // whether a slide's text still fits — no need to list those fields again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splitLongText]);

  if (show === undefined) {
    return <main className="flex min-h-screen items-center justify-center bg-ink text-white/40">Chargement…</main>;
  }
  if (show === null) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-ink text-white/60">
        <p>Présentation introuvable.</p>
        <Link href="/studio" className="text-accent2 hover:underline">Retour au studio</Link>
      </main>
    );
  }

  const addSlides = (items: { reference: string; text: string; version: string }[]) => {
    const newSlides = items.flatMap((it) => {
      const chunks = splitLongText(it.text);
      return chunks.map((chunk) => newSlide(it.reference, chunk, it.version));
    });
    persist({ ...show, slides: [...show.slides, ...newSlides] });
  };

  const addSlide = (reference: string, text: string, version: string) => {
    addSlides([{ reference, text, version }]);
  };

  const editSlide = (id: string, patch: Partial<Pick<Slide, "reference" | "text" | "version">>) => {
    const idx = show.slides.findIndex((s) => s.id === id);
    if (idx === -1) return;
    const merged = { ...show.slides[idx], ...patch };
    const replacement =
      patch.text !== undefined
        ? splitLongText(merged.text).map((chunk, i) =>
            i === 0 ? { ...merged, text: chunk } : newSlide(merged.reference, chunk, merged.version)
          )
        : [merged];
    const slides = [...show.slides];
    slides.splice(idx, 1, ...replacement);
    persist({ ...show, slides });
  };

  const removeSlide = (id: string) => {
    const idx = show.slides.findIndex((s) => s.id === id);
    const next = { ...show, slides: show.slides.filter((s) => s.id !== id) };
    persist(next);
    setActiveIndex((i) => {
      if (i === -1 || idx === -1) return i;
      if (idx === i) return -1; // the active slide itself was removed: no selection
      return idx < i ? i - 1 : i;
    });
  };

  const moveSlide = (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= show.slides.length) return;
    const slides = [...show.slides];
    [slides[index], slides[target]] = [slides[target], slides[index]];
    persist({ ...show, slides });
    if (activeIndex === index) setActiveIndex(target);
    else if (activeIndex === target) setActiveIndex(index);
  };

  const clearSlides = () => {
    if (show.slides.length === 0) return;
    if (!window.confirm("Vider tout le déroulé ? Cette action est irréversible.")) return;
    persist({ ...show, slides: [] });
    setActiveIndex(-1);
    setBlackout(true);
  };

  const setBackground = (background: BackgroundSource) => persist({ ...show, background });

  const handleVideoFile = async (file: File) => {
    await storeMediaBlob(show.id, file);
    setBackground({ type: "videoFile", name: file.name });
  };

  const handleVideoUrl = async (url: string) => {
    await removeMediaBlob(show.id);
    setBackground({ type: "videoUrl", url });
  };

  const handleImageFile = async (file: File) => {
    await storeMediaBlob(show.id, file);
    setBackground({ type: "imageFile", name: file.name });
  };

  const handleImageUrl = async (url: string) => {
    await removeMediaBlob(show.id);
    setBackground({ type: "imageUrl", url });
  };

  const handleClearBackground = async () => {
    await removeMediaBlob(show.id);
    setBackground({ type: "none" });
  };

  return (
    <main className="min-h-screen bg-ink px-6 py-6">
      <div className="mx-auto max-w-[1400px]">
        <header className="sticky top-0 z-20 -mx-6 -mt-6 mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-white/5 bg-ink/95 px-6 py-4 backdrop-blur">
          <div className="flex items-center gap-3">
            <Link href="/studio" className="text-white/40 hover:text-white">←</Link>
            <input
              value={show.title}
              onChange={(e) => persist({ ...show, title: e.target.value })}
              className="rounded-lg border border-transparent bg-transparent px-2 py-1 text-lg font-semibold outline-none hover:border-white/10 focus:border-accent focus:bg-panel"
            />
            <span className="text-xs text-white/30">
              {savedTick > 0 ? "Enregistré" : ""}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setBlackout((b) => !b)}
              className={`rounded-lg border px-4 py-2 text-sm font-medium ${
                blackout
                  ? "border-red-400/50 bg-red-500/20 text-red-300"
                  : "border-white/15 text-white/70 hover:bg-white/5"
              }`}
            >
              {blackout ? "Écran noir actif" : "Passer à l'écran noir"}
            </button>
          </div>
        </header>

        <div className="grid grid-cols-12 gap-6">
          <section className="col-span-12 lg:col-span-3 lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto lg:pr-1">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white/60">Déroulé ({show.slides.length})</h2>
              <button
                onClick={clearSlides}
                disabled={show.slides.length === 0}
                className="text-xs font-medium text-red-400/80 hover:underline disabled:opacity-30 disabled:hover:no-underline"
              >
                Tout effacer
              </button>
            </div>
            <SlideList
              slides={show.slides}
              activeIndex={activeIndex}
              onSelect={goTo}
              onRemove={removeSlide}
              onMove={moveSlide}
              onEdit={editSlide}
            />
          </section>

          <section className="col-span-12 lg:col-span-6">
            <h2 className="mb-2 text-sm font-semibold text-white/60">Aperçu</h2>
            <div
              ref={previewRef}
              className="aspect-video w-full overflow-hidden rounded-xl border border-white/10 shadow-2xl"
            >
              <ProjectionCanvas
                mediaUrl={mediaUrl}
                background={show.background}
                slide={activeSlide}
                style={dragStyle ? { ...show.style, ...dragStyle } : show.style}
                blackout={blackout}
                editable
                onMoveVerse={(p: Point) => setDragStyle((prev) => ({ ...prev, versePos: p }))}
                onMoveReference={(p: Point) => setDragStyle((prev) => ({ ...prev, referencePos: p }))}
                onMoveImage={(p: Point) => setDragStyle((prev) => ({ ...prev, imagePos: p }))}
                onResizeVerse={(s) =>
                  setDragStyle((prev) => ({ ...prev, verseBoxWidth: s.width, verseBoxHeight: s.height }))
                }
                onResizeReference={(s) =>
                  setDragStyle((prev) => ({ ...prev, referenceBoxWidth: s.width, referenceBoxHeight: s.height }))
                }
                onVerseDragEnd={(p: Point) => {
                  setDragStyle(null);
                  persist({ ...show, style: { ...show.style, versePos: p } });
                }}
                onReferenceDragEnd={(p: Point) => {
                  setDragStyle(null);
                  persist({ ...show, style: { ...show.style, referencePos: p } });
                }}
                onImageDragEnd={(p: Point) => {
                  setDragStyle(null);
                  persist({ ...show, style: { ...show.style, imagePos: p } });
                }}
                onVerseResizeEnd={(s) => {
                  setDragStyle(null);
                  persist({ ...show, style: { ...show.style, verseBoxWidth: s.width, verseBoxHeight: s.height } });
                }}
                onReferenceResizeEnd={(s) => {
                  setDragStyle(null);
                  persist({
                    ...show,
                    style: { ...show.style, referenceBoxWidth: s.width, referenceBoxHeight: s.height },
                  });
                }}
              />
            </div>
            <div className="mt-3 flex items-center justify-between">
              <button
                onClick={() => goTo(activeIndex - 1)}
                disabled={activeIndex <= 0}
                className="rounded-lg border border-white/15 px-4 py-2 text-sm text-white/70 hover:bg-white/5 disabled:opacity-30"
              >
                ← Précédent
              </button>
              <p className="text-xs text-white/30">
                Flèches ← → ↑ ↓ pour naviguer · Échap / B pour l&apos;écran noir
              </p>
              <button
                onClick={() => goTo(activeIndex + 1)}
                disabled={activeIndex >= show.slides.length - 1}
                className="rounded-lg border border-white/15 px-4 py-2 text-sm text-white/70 hover:bg-white/5 disabled:opacity-30"
              >
                Suivant →
              </button>
            </div>

            <div className="mt-6">
              <VerseSearch onAdd={addSlide} onAddMany={addSlides} onProjectLive={projectLive} />
            </div>
          </section>

          <section className="col-span-12 space-y-6 lg:col-span-3 lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto lg:pr-1">
            <BackgroundPicker
              background={show.background}
              onVideoFile={handleVideoFile}
              onVideoUrl={handleVideoUrl}
              onImageFile={handleImageFile}
              onImageUrl={handleImageUrl}
              onClear={handleClearBackground}
            />
            <StylePanel
              style={show.style}
              onChange={(patch) => persist({ ...show, style: { ...show.style, ...patch } })}
              showImageControls={show.background.type === "imageFile" || show.background.type === "imageUrl"}
              isVideoBackground={show.background.type === "videoFile" || show.background.type === "videoUrl"}
            />
            <WorshipToolsSync onVerseDetected={projectLive} onNoReferenceDetected={() => setBlackout(true)} />
          </section>
        </div>
      </div>
    </main>
  );
}
