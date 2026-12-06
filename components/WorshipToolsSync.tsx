"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CaptureSource,
  isCaptureAvailable,
  listElectronCaptureSources,
  setElectronCaptureSource,
} from "@/lib/electronBridge";
import { listImportedVersionNames, loadBibleVersion } from "@/lib/bibleDb";
import { ImportedVerse, extractBookNames } from "@/lib/bibleParse";
import { parseOcrReference, resolveReference, matchVersionLabel, StableDetector } from "@/lib/worshipToolsSync";
import type { OcrLine } from "@/lib/ocrEngine";

interface PersistedSettings {
  sourceId: string | null;
  sourceName: string | null;
  versionName: string | null;
  enabled: boolean;
}

const SETTINGS_KEY = "verseflow:worshiptools-sync";
const OCR_INTERVAL_MS = 2000;
// OCR accuracy/speed on a full slide doesn't improve past this; capturing
// at the source's native resolution (often 1080p+) would only slow every
// poll down for no benefit.
const MAX_OCR_WIDTH = 1280;

function loadSettings(): PersistedSettings {
  const fallback: PersistedSettings = { sourceId: null, sourceName: null, versionName: null, enabled: false };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
    return {
      sourceId: parsed.sourceId ?? null,
      sourceName: parsed.sourceName ?? null,
      versionName: parsed.versionName ?? null,
      enabled: parsed.enabled ?? false,
    };
  } catch {
    return fallback;
  }
}

function saveSettings(settings: PersistedSettings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

// Grabs the whole current video frame — no cropping, so there's nothing
// to set up by hand. Downscaled to a fixed max width so OCR'ing a full
// 1080p+ capture every couple of seconds stays fast regardless of the
// source's native resolution.
function captureFullFrame(video: HTMLVideoElement): HTMLCanvasElement | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(1, MAX_OCR_WIDTH / vw);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(vh * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// The reference (e.g. "Jean 1:12 (LSG)") is always printed in a visibly
// smaller font than the verse body around it — that holds regardless of
// where it actually sits, which (confirmed directly) moves up or down
// depending on how many lines the verse body takes, since WorshipTools
// vertically centers the whole text block as a group. A fixed crop region
// was a guess that broke on taller/shorter verses; finding the line with
// the smallest bounding box among everything Tesseract found on the full
// frame locates it directly, however many lines of body text surround it.
//
// Picking purely by size was itself unreliable — any other small text on
// the slide (a watermark, a logo, a stray background pattern Tesseract
// mistakes for a text line) can be smaller than the real reference and
// win by size alone, which looked exactly like "random" failures. A
// reference always contains at least one digit (the chapter:verse), so
// candidates are now restricted to lines that do — ones that couldn't
// possibly be the reference no longer compete for "smallest" at all.
//
// Returns more than one candidate (smallest first) rather than a single
// best guess: on a busy/patterned background, Tesseract's segmentation
// of exactly which pixels form "the smallest line" can vary slightly
// read to read, so trying the next couple of candidates too (cheap —
// they're all targeted re-reads of small regions) catches cases where
// the single best guess wasn't quite it, instead of waiting a full retry
// cycle for another attempt at the same ranking.
function findCandidateLines(lines: OcrLine[], limit = 3): OcrLine[] {
  const withDigits = lines.filter((l) => {
    const compact = l.text.replace(/\s+/g, "");
    return compact.length >= 4 && /\d/.test(compact);
  });
  const pool = withDigits.length > 0 ? withDigits : lines.filter((l) => l.text.replace(/\s+/g, "").length >= 4);
  const height = (l: OcrLine) => l.bbox.y1 - l.bbox.y0;
  return [...pool].sort((a, b) => height(a) - height(b)).slice(0, limit);
}

// Crops a generous margin around one detected line's bounding box —
// mapped from the (possibly downscaled) canvas it was found on back to
// the video's native resolution — and upscales it well above its native
// size, the same way a manually-positioned crop would have, except aimed
// automatically at wherever the reference actually turned out to be this
// time instead of a fixed guess.
function captureAroundLine(
  video: HTMLVideoElement,
  line: OcrLine,
  sourceWidth: number,
  sourceHeight: number
): HTMLCanvasElement | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || !sourceWidth || !sourceHeight) return null;
  const scaleX = vw / sourceWidth;
  const scaleY = vh / sourceHeight;
  const lineHeight = (line.bbox.y1 - line.bbox.y0) * scaleY;
  const lineWidth = (line.bbox.x1 - line.bbox.x0) * scaleX;
  const padY = lineHeight * 1.5;
  const padX = Math.max(lineWidth * 0.5, vw * 0.05);
  const sx = Math.max(0, line.bbox.x0 * scaleX - padX);
  const sy = Math.max(0, line.bbox.y0 * scaleY - padY);
  const sw = Math.min(vw - sx, lineWidth + 2 * padX);
  const sh = Math.min(vh - sy, lineHeight + 2 * padY);
  if (sw <= 0 || sh <= 0) return null;
  const scale = Math.max(1, 420 / sh);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// Last-resort fallback for when the full-frame pass found no text lines
// at all to target (a blank/transition frame, say) — covers a generous
// middle band of the frame rather than guessing a single fixed position.
function captureFallbackBand(video: HTMLVideoElement): HTMLCanvasElement | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const bandHeight = Math.round(vh * 0.6);
  const scale = Math.max(1, 500 / bandHeight);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(bandHeight * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(video, 0, Math.round(vh * 0.1), vw, bandHeight, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// Cheap "is this literally the same frame as last time" signature — not a
// real hash, just a sum over a tiny downsampled grid, enough to catch the
// known Windows bug where screen/window capture gets stuck silently
// replaying one stale frame (Chromium's WGC capturer failing to deliver
// new ones). Good enough to flag that, not meant for anything stricter.
function frameSignature(canvas: HTMLCanvasElement): number | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const w = Math.min(16, canvas.width);
  const h = Math.min(16, canvas.height);
  if (w <= 0 || h <= 0) return null;
  const { data } = ctx.getImageData(0, 0, w, h);
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum = (sum + data[i]) | 0;
  return sum;
}

const FROZEN_FRAME_WARNING_MS = 6000;

export interface WorshipToolsSyncProps {
  // Fired once a reference has been read back-to-back and resolved
  // against the selected Bible version — the parent re-uses its existing
  // "add to déroulé + show live" flow, exactly as if the user had clicked
  // a search result themselves.
  onVerseDetected: (reference: string, text: string, version: string) => void;
  // Fired once no reference could be found for two polls in a row —
  // WorshipTools has most likely moved on to something that isn't a
  // Bible verse. The parent is expected to switch to blackout.
  onNoReferenceDetected?: () => void;
}

export default function WorshipToolsSync({ onVerseDetected, onNoReferenceDetected }: WorshipToolsSyncProps) {
  const [available, setAvailable] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [settings, setSettings] = useState<PersistedSettings>(() => loadSettings());
  const [sources, setSources] = useState<CaptureSource[] | null>(null);
  const [loadingSources, setLoadingSources] = useState(false);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [lastDetection, setLastDetection] = useState<{ reference: string; at: number } | null>(null);
  const [lastPollAt, setLastPollAt] = useState<number | null>(null);
  const [lastOcrText, setLastOcrText] = useState<string>("");
  const [lastParsedReference, setLastParsedReference] = useState<string | null>(null);
  const [detectedVersionLabel, setDetectedVersionLabel] = useState<string | null>(null);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [frozenCapture, setFrozenCapture] = useState(false);
  const [previewTick, setPreviewTick] = useState(0);

  const [importedNames, setImportedNames] = useState<string[]>([]);
  const [verses, setVerses] = useState<ImportedVerse[] | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const detectorRef = useRef(new StableDetector(2));
  const frameSigRef = useRef<{ sig: number; since: number } | null>(null);
  const noReferenceStreakRef = useRef(0);
  const blackoutFiredRef = useRef(false);
  // Other imported versions get loaded lazily and cached here the first
  // time WorshipTools is seen displaying them, so switching translations
  // mid-service doesn't mean reloading one from disk on every single poll.
  const versionVersesCacheRef = useRef<Map<string, ImportedVerse[]>>(new Map());

  useEffect(() => {
    setAvailable(isCaptureAvailable());
    setImportedNames(listImportedVersionNames());
  }, []);

  useEffect(() => {
    const name = settings.versionName ?? importedNames[0] ?? null;
    if (!name) {
      setVerses(null);
      return;
    }
    let cancelled = false;
    loadBibleVersion(name).then((v) => {
      if (cancelled) return;
      const loaded = v ?? [];
      setVerses(loaded);
      versionVersesCacheRef.current.set(name, loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [settings.versionName, importedNames]);

  // Loads (and caches) a specific imported version's verses on demand —
  // used when the OCR'd "(VERSION)" label matches an imported version
  // other than the one currently selected in the dropdown.
  const getVersesForVersionName = useCallback(async (name: string): Promise<ImportedVerse[] | null> => {
    const cache = versionVersesCacheRef.current;
    if (cache.has(name)) return cache.get(name)!;
    const loaded = await loadBibleVersion(name);
    if (loaded) cache.set(name, loaded);
    return loaded ?? null;
  }, []);

  const updateSettings = useCallback((patch: Partial<PersistedSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const stopStream = useCallback(() => {
    setStream((prev) => {
      prev?.getTracks().forEach((t) => t.stop());
      return null;
    });
  }, []);

  useEffect(() => stopStream, [stopStream]);

  const openPicker = async () => {
    setStatusError(null);
    setLoadingSources(true);
    try {
      const list = await listElectronCaptureSources();
      setSources(list);
    } catch {
      setStatusError("Impossible de lister les fenêtres disponibles.");
    } finally {
      setLoadingSources(false);
    }
  };

  const chooseSource = async (source: CaptureSource) => {
    setStatusError(null);
    try {
      await setElectronCaptureSource(source.id);
      const media = await navigator.mediaDevices.getDisplayMedia({ video: true });
      media.getVideoTracks()[0]?.addEventListener("ended", () => {
        stopStream();
        setStatusError("La capture s'est arrêtée (fenêtre fermée ?). Resélectionnez la source.");
      });
      stopStream();
      setStream(media);
      updateSettings({ sourceId: source.id, sourceName: source.name });
      detectorRef.current.reset();
      frameSigRef.current = null;
      noReferenceStreakRef.current = 0;
      blackoutFiredRef.current = false;
      setFrozenCapture(false);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : "Échec de la capture de cette source.");
    }
  };

  // Attach/detach the chosen stream to the hidden <video> element used
  // both for the live preview thumbnail and the OCR polling loop.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = stream;
    if (stream) video.play().catch(() => {});
  }, [stream]);

  // Setup-mode preview only: redraw the full frame every second so the
  // user can see what's actually being captured, without running this
  // (slightly wasteful) draw loop once the panel is collapsed. Purely
  // informational now — there's no rectangle to position against it.
  useEffect(() => {
    if (!expanded || !stream) return;
    const video = videoRef.current;
    const canvas = previewCanvasRef.current;
    if (!video || !canvas) return;
    const id = setInterval(() => {
      if (!video.videoWidth) return;
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
      setPreviewTick((t) => t + 1);
    }, 1000);
    return () => clearInterval(id);
  }, [expanded, stream]);

  // The actual sync loop: OCR the whole captured frame, resolve any
  // recognized reference to a verse, and fire onVerseDetected once a
  // *new* reference reads stable twice in a row. Runs whenever a stream
  // is attached and the user has enabled sync — independent of whether
  // the setup panel is expanded, since the whole point is to keep
  // working unattended through a service.
  useEffect(() => {
    if (!settings.enabled || !stream || !verses || verses.length === 0) return;
    const video = videoRef.current;
    if (!video) return;
    let cancelled = false;
    let running = false;
    const id = setInterval(async () => {
      if (running || cancelled) return;
      running = true;
      try {
        const frame = captureFullFrame(video);
        if (!frame) return;

        const sig = frameSignature(frame);
        if (sig !== null) {
          const prev = frameSigRef.current;
          if (prev && prev.sig === sig) {
            setFrozenCapture(Date.now() - prev.since > FROZEN_FRAME_WARNING_MS);
          } else {
            frameSigRef.current = { sig, since: Date.now() };
            setFrozenCapture(false);
          }
        }

        const { recognizeDetailed } = await import("@/lib/ocrEngine");
        let text: string;
        let lines: OcrLine[];
        try {
          const first = await recognizeDetailed(frame);
          text = first.text;
          lines = first.lines;
          setOcrError(null);
        } catch (err) {
          if (cancelled) return;
          setOcrError(err instanceof Error ? err.message : String(err));
          setLastPollAt(Date.now());
          return;
        }
        if (cancelled) return;

        // Parses one OCR read and resolves it against whichever version
        // its "(VERSION)" label points to (if that label matches one of
        // the user's imported versions), falling back to the dropdown's
        // selected version otherwise.
        const defaultVersionName = settings.versionName ?? importedNames[0] ?? "";
        const tryResolve = async (candidateText: string) => {
          const bookNames = extractBookNames(verses);
          const parsed = parseOcrReference(candidateText, bookNames);
          if (!parsed) {
            return { detected: null as ReturnType<typeof resolveReference>, versionLabel: null as string | null, versionUsed: defaultVersionName };
          }
          let targetVerses = verses;
          let versionUsed = defaultVersionName;
          if (parsed.versionLabel) {
            const matchedName = matchVersionLabel(parsed.versionLabel, importedNames);
            if (matchedName && matchedName !== versionUsed) {
              const altVerses = await getVersesForVersionName(matchedName);
              if (altVerses && altVerses.length > 0) {
                targetVerses = altVerses;
                versionUsed = matchedName;
              }
            }
          }
          return { detected: resolveReference(parsed, targetVerses), versionLabel: parsed.versionLabel, versionUsed };
        };

        let result = await tryResolve(text);
        if (!result.detected) {
          // The reference is consistently smaller text than the verse
          // body, so it's often unreadable in the downscaled full frame
          // even when the body OCR'd fine. Rather than guess a fixed
          // position for it (broke on verses with a different number of
          // lines, since the whole text block sits vertically centered
          // as a group), locate whichever line Tesseract found with the
          // smallest bounding box — that's consistently the reference,
          // whatever the verse's length — and re-read just around it,
          // upscaled. Retried a few times a beat apart: switching the
          // background video in WorshipTools can leave the captured frame
          // showing a stale/blended mix of the old and new background for
          // a second or more (a compositor-level glitch, not an OCR
          // problem), and re-capturing a fresh frame + fresh lines each
          // attempt gives it time to settle rather than just retargeting
          // the same bad frame six times in a row.
          let currentLines = lines;
          let currentFrameW = frame.width;
          let currentFrameH = frame.height;
          for (let attempt = 0; attempt < 6 && !result.detected; attempt++) {
            if (attempt > 0) {
              await new Promise((r) => setTimeout(r, 400));
              if (cancelled) return;
              const freshFrame = captureFullFrame(video);
              if (freshFrame) {
                try {
                  const fresh = await recognizeDetailed(freshFrame);
                  currentLines = fresh.lines;
                  currentFrameW = freshFrame.width;
                  currentFrameH = freshFrame.height;
                  text = text ? `${text}\n---\n${fresh.text}` : fresh.text;
                  const freshResult = await tryResolve(fresh.text);
                  if (freshResult.detected) {
                    result = freshResult;
                    break;
                  } else if (!result.versionLabel && freshResult.versionLabel) {
                    result = { ...result, versionLabel: freshResult.versionLabel };
                  }
                } catch {
                  // Keep the previous lines/frame dimensions and try
                  // targeting with those instead of giving up this round.
                }
              }
            }
            const candidateLines = findCandidateLines(currentLines);
            const targets = candidateLines.length > 0 ? candidateLines : [null];
            for (const candidateLine of targets) {
              if (result.detected) break;
              const targeted = candidateLine
                ? captureAroundLine(video, candidateLine, currentFrameW, currentFrameH)
                : captureFallbackBand(video);
              if (!targeted) continue;
              try {
                const targetedResult = await recognizeDetailed(targeted);
                if (cancelled) return;
                text = text ? `${text}\n---\n${targetedResult.text}` : targetedResult.text;
                const resolved = await tryResolve(targetedResult.text);
                if (resolved.detected) result = resolved;
                else if (!result.versionLabel && resolved.versionLabel) {
                  result = { ...result, versionLabel: resolved.versionLabel };
                }
              } catch {
                // The full-frame pass above already succeeded (or this
                // poll would have returned already), so a failure here
                // just means one fewer chance this round — not worth
                // surfacing as an error.
              }
            }
          }
        }

        setLastPollAt(Date.now());
        setLastOcrText(text);
        setLastParsedReference(result.detected?.reference ?? null);
        setDetectedVersionLabel(result.versionLabel);

        if (result.detected) {
          noReferenceStreakRef.current = 0;
          blackoutFiredRef.current = false;
        } else {
          noReferenceStreakRef.current += 1;
          // WorshipTools has likely moved on to something that isn't a
          // Bible verse (announcements, lyrics...) — stop showing the
          // last verse indefinitely once that's been true for more than
          // one poll in a row (a single miss is routine OCR noise, not
          // evidence the slide actually changed).
          if (noReferenceStreakRef.current >= 2 && !blackoutFiredRef.current) {
            blackoutFiredRef.current = true;
            onNoReferenceDetected?.();
          }
        }

        const fired = detectorRef.current.feed(result.detected);
        if (fired) {
          setLastDetection({ reference: fired.reference, at: Date.now() });
          onVerseDetected(fired.reference, fired.text, result.versionUsed);
        }
      } finally {
        running = false;
      }
    }, OCR_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [settings.enabled, settings.versionName, stream, verses, importedNames, onVerseDetected, onNoReferenceDetected]);

  const canEnable = Boolean(stream && verses && verses.length > 0);
  const previewDataUrl = useMemo(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas || !canvas.width) return null;
    return canvas.toDataURL();
    // previewTick is the only thing that changes without canvas identity
    // changing, so it has to stay a dependency even though it's unused.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewTick]);

  if (!available) {
    return (
      <div className="rounded-xl border border-white/10 bg-panel p-4">
        <h3 className="mb-1 text-sm font-semibold text-white/80">Synchronisation WorshipTools</h3>
        <p className="text-xs text-white/40">
          Disponible uniquement dans l&apos;application de bureau VerseFlow (pas dans un navigateur).
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-white/10 bg-panel p-4">
      <button
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between text-left"
      >
        <h3 className="text-sm font-semibold text-white/80">Synchronisation WorshipTools</h3>
        <span className="text-xs text-white/40">{expanded ? "Réduire ▲" : "Configurer ▼"}</span>
      </button>
      <p className="mt-0.5 text-[10px] text-white/20">
        build {process.env.NEXT_PUBLIC_BUILD_COMMIT ?? "inconnu"}
      </p>

      <div className="mt-2 flex items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs text-white/60">
          <input
            type="checkbox"
            checked={settings.enabled}
            disabled={!canEnable}
            onChange={(e) => updateSettings({ enabled: e.target.checked })}
          />
          Projection automatique active
        </label>
        {lastDetection && (
          <span className="text-xs text-white/40">Dernier verset : {lastDetection.reference}</span>
        )}
      </div>

      {settings.enabled && stream && (
        <p className="mt-1 text-[11px] text-white/30">
          {lastPollAt
            ? `Dernière lecture d'écran : il y a ${Math.max(0, Math.round((Date.now() - lastPollAt) / 1000))}s`
            : "Lecture d'écran en cours…"}
        </p>
      )}

      {!stream && settings.sourceName && (
        <p className="mt-2 text-xs text-amber-300/80">
          Capture non active pour « {settings.sourceName} ». Cliquez sur « Choisir une fenêtre » pour la reprendre.
        </p>
      )}
      {frozenCapture && (
        <p className="mt-2 text-xs text-amber-300/80">
          ⚠️ L&apos;image capturée ne change plus depuis plusieurs secondes — problème connu de capture d&apos;écran
          sur certains PC Windows. Essayez de resélectionner la source, ou signalez-le si ça persiste.
        </p>
      )}
      {statusError && <p className="mt-2 text-xs text-red-400">{statusError}</p>}

      {expanded && (
        <div className="mt-3 space-y-3 rounded-lg border border-white/10 bg-ink p-3">
          <p className="text-xs text-white/40">
            Choisissez la fenêtre (ou l&apos;écran) où WorshipTools Presenter projette. Aucun cadrage n&apos;est
            nécessaire : toute la diapositive est analysée automatiquement pour y repérer une référence biblique
            (ex. « Jean 3:16 »).
          </p>

          <div>
            <label className="mb-1 block text-xs text-white/50">Version à utiliser pour la correspondance</label>
            <select
              value={settings.versionName ?? importedNames[0] ?? ""}
              onChange={(e) => updateSettings({ versionName: e.target.value })}
              className="w-full rounded-lg border border-white/10 bg-panel px-3 py-2 text-sm outline-none focus:border-accent"
            >
              {importedNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>

          <button
            onClick={openPicker}
            disabled={loadingSources}
            className="w-full rounded-lg border border-white/15 px-3 py-2 text-xs text-white/80 hover:bg-white/5 disabled:opacity-40"
          >
            {loadingSources ? "Recherche des fenêtres…" : "Choisir une fenêtre ou un écran…"}
          </button>

          {sources && (
            <div className="grid grid-cols-3 gap-2">
              {sources.map((source) => (
                <button
                  key={source.id}
                  onClick={() => chooseSource(source)}
                  className={`rounded-lg border p-1 text-left hover:border-accent ${
                    settings.sourceId === source.id ? "border-accent" : "border-white/10"
                  }`}
                >
                  {source.thumbnailDataUrl && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={source.thumbnailDataUrl} alt="" className="mb-1 w-full rounded" />
                  )}
                  <span className="block truncate text-[11px] text-white/60">{source.name}</span>
                </button>
              ))}
            </div>
          )}

          <video ref={videoRef} className="hidden" muted playsInline />

          {stream && (
            <div>
              <p className="mb-1 text-xs text-white/50">Ce qui est actuellement capturé :</p>
              <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-white/10 bg-black">
                <canvas ref={previewCanvasRef} className="hidden" />
                {previewDataUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={previewDataUrl} alt="" className="absolute inset-0 h-full w-full" />
                )}
              </div>
            </div>
          )}

          {settings.enabled && stream && (
            <div className="rounded-lg border border-white/10 bg-panel p-2">
              <p className="text-[11px] font-medium text-white/50">
                Diagnostic — si rien ne se projette, regardez ici :
              </p>
              {ocrError && (
                <p className="mt-1 text-[11px] text-red-400">
                  Erreur de lecture OCR : {ocrError}
                </p>
              )}
              <p className="mt-1 text-[11px] text-white/40">
                Référence reconnue :{" "}
                {lastParsedReference ? (
                  <span className="text-accent2">{lastParsedReference}</span>
                ) : (
                  <span className="text-amber-300/80">
                    aucune {lastOcrText ? "(le texte OCR ne contient pas de référence reconnaissable)" : ""}
                  </span>
                )}
              </p>
              <p className="mt-1 text-[11px] text-white/40">
                Version détectée :{" "}
                {detectedVersionLabel ? (
                  <span className="text-accent2">{detectedVersionLabel}</span>
                ) : (
                  <span className="text-white/30">aucune</span>
                )}
              </p>
              <p className="mt-1 text-[11px] text-white/30">Dernier texte lu par l&apos;OCR :</p>
              <pre className="mt-0.5 max-h-20 overflow-y-auto whitespace-pre-wrap break-words rounded bg-ink p-1.5 text-[10px] text-white/50">
                {lastOcrText || "(rien pour l'instant)"}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
