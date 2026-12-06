const { app, BrowserWindow, Menu, shell, screen, session, ipcMain, nativeImage, desktopCapturer } = require("electron");
const path = require("path");
const http = require("http");
const fs = require("fs");

// Must be set before the app is ready / the GPU process starts. On some
// Windows machines (seen on hybrid-GPU laptops), Chromium's Windows
// Graphics Capture (WGC) backend for desktopCapturer/getDisplayMedia
// fails to ever produce a fresh frame — it logs a flood of
// "wgc_capture_session.cc ProcessFrame failed, using existing frame" and
// WorshipToolsSync's capture silently never updates, since it keeps
// reading the same stale frame. CalculateNativeWinOcclusion has also
// been linked to capture/render stalls on Windows in unrelated Electron
// apps. Disabling unknown feature names is a harmless no-op on Chromium
// versions where they don't exist, so this is safe to always pass.
if (process.platform === "win32") {
  app.commandLine.appendSwitch(
    "disable-features",
    "CalculateNativeWinOcclusion,AllowWgcScreenCapturer,AllowWgcWindowCapturer"
  );
}

// Without this, launching VerseFlow a second time (e.g. once via `npm run
// electron:dev` during testing and once via the installed app, or just
// double-launching by habit) starts a second, completely independent
// process. Both write to the same shared VerseFlowLIVERender.png on the
// Desktop, so closing the window you can see does nothing to the other
// instance still quietly running in the background — OBS's Image Source
// keeps showing whatever that orphaned instance last rendered, which
// looks exactly like "the display keeps going even though VerseFlow is
// closed". Only the first instance gets the lock; every later launch
// quits immediately instead of starting a second copy.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  return;
}

const PORT = 4173;
const LIVE_ASPECT_RATIO = 16 / 9;
// Larger on Windows, where the live window is captured directly (Window
// Capture) rather than via an OBS Browser Source, so its on-screen pixel
// size is what determines OBS output quality there.
const LIVE_WIDTH = process.platform === "win32" ? 1280 : 480;
const LIVE_HEIGHT = Math.round(LIVE_WIDTH / LIVE_ASPECT_RATIO);
const LIVE_MARGIN = 24;
const PRELOAD_PATH = path.join(__dirname, "preload.js");
let mainWindow;
let server;
const liveWindows = new Map();

// Headless render pipeline: instead of (or alongside) an on-screen live
// window, mirror whatever live state is currently pushed into a hidden
// window and snapshot it to a single well-known PNG file, for setups that
// feed OBS an Image Source rather than a Browser/Window Capture. Any
// presentation's pushes land here — there's only ever one output file.
const RENDER_WIDTH = 1920;
const RENDER_HEIGHT = 1080;
// Fallback only: the live page pings "live-render-ready" once its content
// (background image included) has actually finished painting, and that
// triggers an immediate capture — this fixed delay is just a safety net in
// case that signal is ever lost, so a generous value is fine here.
const RENDER_CAPTURE_FALLBACK_MS = 800;
// See scheduleConfirmCapture() below for why a second capture follows
// every "real" one.
const RENDER_CONFIRM_DELAY_MS = 200;
let renderWindow = null;
let renderCaptureTimer = null;
let renderConfirmTimer = null;
let lastPushedLiveState = null;
let renderOutputPath = null;
// Set right before the app tears down its windows, so a state push or a
// capture callback that was already in flight can't sneak in and rewrite
// the output file after it's been blanked below.
let isQuitting = false;

// app.getPath must not be called until the app is ready, so this is
// resolved lazily (getRenderWindow/captureRenderWindowNow only ever run
// after app.whenReady()) rather than at module load time.
function getRenderOutputPath() {
  if (!renderOutputPath) {
    renderOutputPath = path.join(app.getPath("desktop"), "VerseFlowLIVERender.png");
  }
  return renderOutputPath;
}

function getRenderWindow() {
  if (renderWindow && !renderWindow.isDestroyed()) return renderWindow;
  renderWindow = new BrowserWindow({
    width: RENDER_WIDTH,
    height: RENDER_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    paintWhenInitiallyHidden: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: PRELOAD_PATH,
      backgroundThrottling: false,
    },
  });
  // "render" is never a real show id, so this page just sits idle
  // (nothing pushed yet) until the first live-state-push arrives over IPC.
  renderWindow.loadURL(`http://127.0.0.1:${PORT}/live/render`);
  renderWindow.webContents.once("did-finish-load", () => {
    if (lastPushedLiveState) {
      renderWindow.webContents.send("live-state-update", lastPushedLiveState);
      scheduleRenderCaptureFallback();
    }
  });
  return renderWindow;
}

// Overwrites the exported PNG with a fully transparent frame, the same
// output an active blackout produces — so an OBS Image Source pointed at
// this file goes blank the moment VerseFlow quits instead of freezing on
// whatever verse was on screen last.
function writeBlankRenderOutput() {
  try {
    const buffer = Buffer.alloc(RENDER_WIDTH * RENDER_HEIGHT * 4, 0);
    const blank = nativeImage.createFromBitmap(buffer, { width: RENDER_WIDTH, height: RENDER_HEIGHT });
    fs.writeFileSync(getRenderOutputPath(), blank.toPNG());
  } catch (err) {
    console.error("Failed to blank VerseFlowLIVERender.png on quit:", err);
  }
}

async function captureRenderWindowNow() {
  if (isQuitting) return;
  if (!renderWindow || renderWindow.isDestroyed()) return;
  try {
    let image = await renderWindow.webContents.capturePage();
    // capturePage() returns pixels at the display's current scale factor
    // (e.g. 2880x1620 at 150% Windows scaling, 3840x2160 at 200%), not the
    // window's logical RENDER_WIDTH x RENDER_HEIGHT. OBS's Image Source
    // reads the file's actual pixel size and, unless the user manually
    // stretches it to fit the scene, displays it at that native size — on
    // a 1920x1080 canvas a larger image renders zoomed in and cropped,
    // which looks like the verse having shifted from where the in-app
    // preview (always logical, scale-independent) shows it. Normalizing
    // to the fixed logical size here keeps the exported PNG's pixel
    // dimensions constant across machines, regardless of display scaling.
    const size = image.getSize();
    if (size.width !== RENDER_WIDTH || size.height !== RENDER_HEIGHT) {
      image = image.resize({ width: RENDER_WIDTH, height: RENDER_HEIGHT, quality: "best" });
    }
    fs.writeFileSync(getRenderOutputPath(), image.toPNG());
  } catch (err) {
    console.error("Failed to write VerseFlowLIVERender.png:", err);
  }
}

function scheduleRenderCaptureFallback() {
  if (isQuitting) return;
  if (renderCaptureTimer) clearTimeout(renderCaptureTimer);
  renderCaptureTimer = setTimeout(() => {
    renderCaptureTimer = null;
    captureRenderWindowNow();
    scheduleConfirmCapture();
  }, RENDER_CAPTURE_FALLBACK_MS);
}

// capturePage() reads the compositor's current painted frame, which can
// occasionally lag a beat behind "ready" (the DOM/asset-load signal) —
// e.g. a background image whose decode just finished isn't guaranteed to
// have reached the screen buffer at the exact instant this fires. A
// confirm capture shortly after catches that case; there's no visible
// cost since this is a hidden window and OBS only ever reads whatever is
// currently on disk.
function scheduleConfirmCapture() {
  if (isQuitting) return;
  if (renderConfirmTimer) clearTimeout(renderConfirmTimer);
  renderConfirmTimer = setTimeout(() => {
    renderConfirmTimer = null;
    captureRenderWindowNow();
  }, RENDER_CONFIRM_DELAY_MS);
}

// Relays state pushed by the studio window straight to the matching live
// window's renderer, over IPC — same-process and independent of the
// HTTP/SSE sync (which the live window still uses too, and which OBS's
// Browser Source relies on since it isn't an Electron window at all). Also
// mirrors every push into the hidden render window, regardless of which
// show/live window (if any) it targets, and re-snapshots the PNG output.
ipcMain.on("live-state-push", (_event, { showId, state }) => {
  const win = liveWindows.get(`verseflow-live-${showId}`);
  if (win && !win.isDestroyed()) {
    win.webContents.send("live-state-update", state);
  }
  lastPushedLiveState = state;
  getRenderWindow().webContents.send("live-state-update", state);
  scheduleRenderCaptureFallback();
});

// The live page's own cue that its current frame is actually painted and
// safe to screenshot — supersedes the fallback timer above when it arrives.
ipcMain.on("live-render-ready", (event) => {
  if (!renderWindow || event.sender !== renderWindow.webContents) return;
  if (renderCaptureTimer) {
    clearTimeout(renderCaptureTimer);
    renderCaptureTimer = null;
  }
  captureRenderWindowNow();
  scheduleConfirmCapture();
});

// Lets the renderer (WorshipToolsSync's source picker) list the windows
// and screens available to capture, with a thumbnail to help the user
// pick the right one. The actual video stream is then grabbed directly in
// the renderer via getUserMedia with this id as chromeMediaSourceId —
// desktopCapturer itself only hands out the catalog, not pixels.
ipcMain.handle("capture-list-sources", async () => {
  const sources = await desktopCapturer.getSources({
    types: ["window", "screen"],
    thumbnailSize: { width: 320, height: 180 },
  });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    thumbnailDataUrl: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
  }));
});

// getDisplayMedia() normally pops the OS/Electron source picker every time
// it's called. WorshipToolsSync has its own thumbnail picker instead, so
// the renderer records the user's choice here right before calling
// getDisplayMedia(), and the handler below answers deterministically with
// that exact source — no second picker, no re-prompting on every restart
// of the capture loop.
let pendingCaptureSourceId = null;
ipcMain.handle("capture-set-selected-source", (_event, id) => {
  pendingCaptureSourceId = id;
});

function getAppDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "app")
    : path.join(__dirname, "..");
}

async function startServer() {
  const dir = getAppDir();
  const next = require(path.join(dir, "node_modules", "next"));
  const nextApp = next({ dev: false, dir });
  const handle = nextApp.getRequestHandler();
  await nextApp.prepare();

  server = http.createServer((req, res) => handle(req, res));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", resolve);
  });
}

function isLiveFrame(frameName) {
  return Boolean(frameName) && frameName.startsWith("verseflow-live-");
}

function attachLiveWindowHandling(contents) {
  contents.setWindowOpenHandler(({ url, frameName }) => {
    if (!url.startsWith(`http://127.0.0.1:${PORT}`)) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    const existing = liveWindows.get(frameName);
    if (existing && !existing.isDestroyed()) {
      existing.focus();
      return { action: "deny" };
    }
    if (isLiveFrame(frameName)) {
      const { workArea } = screen.getPrimaryDisplay();
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          title: "VerseFlow LIVE",
          width: LIVE_WIDTH,
          height: LIVE_HEIGHT,
          x: workArea.x + LIVE_MARGIN,
          y: workArea.y + workArea.height - LIVE_HEIGHT - LIVE_MARGIN,
          frame: false,
          transparent: true,
          backgroundColor: "#00000000",
          hasShadow: false,
          alwaysOnTop: false,
          fullscreenable: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            preload: PRELOAD_PATH,
          },
        },
      };
    }
    return { action: "allow" };
  });

  contents.on("did-create-window", (childWindow, details) => {
    if (details.frameName) {
      liveWindows.set(details.frameName, childWindow);
      childWindow.on("closed", () => liveWindows.delete(details.frameName));
    }
    if (isLiveFrame(details.frameName)) {
      childWindow.setAspectRatio(LIVE_ASPECT_RATIO);
      // Frameless windows have no menu/title bar, so the OS close shortcut
      // still needs to be wired up manually.
      childWindow.webContents.on("before-input-event", (event, input) => {
        const closeCombo =
          input.type === "keyDown" &&
          input.key.toLowerCase() === "w" &&
          (input.meta || input.control);
        if (closeCombo) {
          event.preventDefault();
          childWindow.close();
        }
      });
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    title: "VerseFlow",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: PRELOAD_PATH,
    },
  });
  attachLiveWindowHandling(mainWindow.webContents);
  mainWindow.loadURL(`http://127.0.0.1:${PORT}/studio`);
  mainWindow.on("closed", () => {
    // The hidden render window is a real BrowserWindow, so without this it
    // would keep counting toward "window-all-closed" forever and the app
    // would never quit on Windows/Linux after the user closes the main one.
    if (renderWindow && !renderWindow.isDestroyed()) {
      renderWindow.destroy();
    }
  });
}

Menu.setApplicationMenu(null);

app.whenReady().then(async () => {
  // Answers every getDisplayMedia() call from the renderer with whichever
  // window/screen was most recently chosen in WorshipToolsSync's own
  // picker (via capture-set-selected-source above), instead of showing
  // Electron's built-in picker. If nothing was chosen yet, denying (an
  // empty callback) makes getDisplayMedia() reject instead of hanging.
  session.defaultSession.setDisplayMediaRequestHandler(
    (_request, callback) => {
      if (!pendingCaptureSourceId) {
        callback({});
        return;
      }
      desktopCapturer.getSources({ types: ["window", "screen"] }).then((sources) => {
        const match = sources.find((s) => s.id === pendingCaptureSourceId);
        callback(match ? { video: match } : {});
      });
    },
    { useSystemPicker: false }
  );

  try {
    await startServer();
    createWindow();
  } catch (err) {
    console.error("Failed to start the VerseFlow server:", err);
    app.quit();
  }
});

// Fires in the FIRST instance when a second launch was blocked above —
// brings the existing window forward instead of silently doing nothing,
// so it's obvious the app was already running.
app.on("second-instance", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on("window-all-closed", () => {
  if (server) server.close();
  if (process.platform !== "darwin") app.quit();
});

// Fires for every real quit path (closing the last window on
// Windows/Linux funnels into app.quit() above, Cmd+Q/dock-quit on macOS,
// an OS shutdown signal) — unlike window-all-closed, it's never emitted
// just from closing windows while the app stays running (e.g. macOS with
// no window open), so it can't wrongly freeze future captures there.
app.on("before-quit", () => {
  isQuitting = true;
  if (renderCaptureTimer) {
    clearTimeout(renderCaptureTimer);
    renderCaptureTimer = null;
  }
  if (renderConfirmTimer) {
    clearTimeout(renderConfirmTimer);
    renderConfirmTimer = null;
  }
  writeBlankRenderOutput();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
