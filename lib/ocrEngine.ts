"use client";

// Thin wrapper around tesseract.js, configured to load its worker, WASM
// core and French language data from files bundled with the app (public/
// tesseract/) instead of a CDN — the capture/OCR loop has to keep working
// at a live service with no internet, and shouldn't depend on a network
// fetch succeeding on first use either way.
//
// Only ever imported dynamically (`await import("@/lib/ocrEngine")`) from
// a client-side effect, never at module-eval time: creating the worker
// spins up a real Web Worker, which doesn't exist during Next's
// build/SSR pass.

let workerPromise: Promise<import("tesseract.js").Worker> | null = null;

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker, OEM, PSM } = await import("tesseract.js");
      // tesseract.js's worker script wraps workerPath in a Blob and
      // loads it via importScripts() from inside that blob — resolving
      // a root-relative path ("/tesseract/...") against a blob: URL's
      // base throws "The URL '...' is invalid" on some Chromium builds
      // (seen in the packaged Electron app, not during local dev/testing
      // here, which is exactly why this slipped through). Using a fully
      // qualified URL (with origin) sidesteps that resolution entirely,
      // and workerBlobURL: false additionally skips the blob wrapping
      // altogether as a second, independent safeguard.
      const origin = typeof window !== "undefined" ? window.location.origin : "";
      const worker = await createWorker("fra", OEM.LSTM_ONLY, {
        workerPath: `${origin}/tesseract/worker.min.js`,
        corePath: `${origin}/tesseract/`,
        langPath: `${origin}/tesseract/`,
        workerBlobURL: false,
        gzip: true,
      });
      // The whole captured slide is scanned (no manual crop), which
      // typically has a handful of separate text blocks — title,
      // reference, verse body — scattered over an image/video
      // background rather than forming one coherent page, so "sparse
      // text" segmentation finds them far more reliably than the
      // page/column-oriented default.
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
      return worker;
    })().catch((err) => {
      // Don't let a failed init (e.g. one of the /tesseract/* files
      // missing or failing to load) get cached forever — without this,
      // every single future call would keep awaiting this same rejected
      // promise and silently keep returning no text, with no way to
      // recover short of restarting the app.
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

// Recognizes text from a canvas (the full captured frame). Lets failures
// propagate — the caller polls repeatedly anyway, and needs to know when
// a read actually failed (vs. genuinely found no text) to surface it
// instead of silently doing nothing forever.
export async function recognizeText(source: HTMLCanvasElement): Promise<string> {
  const worker = await getWorker();
  const { data } = await worker.recognize(source);
  return data.text ?? "";
}

export async function terminateOcrEngine(): Promise<void> {
  if (!workerPromise) return;
  const pending = workerPromise;
  workerPromise = null;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    // Already gone or never finished loading — nothing to clean up.
  }
}
