import { useEffect, useMemo, useReducer, useRef, useState } from "react";

import { parseWatchDataSnapshot } from "../../shared/watch-ui/index.ts";
import claudeBuddyGif from "./assets/pets/claude-buddy.gif";
import codexRedPandaGif from "./assets/pets/codex-redpanda.gif";
import dshWhaleGif from "./assets/pets/dsh-whale.gif";
import { SCENES, createSceneState } from "./demoScenes.js";
import { reduceSimulator } from "./simState.js";
import { WATCH_SIZE, eventForTap, renderWatch } from "./watchRenderer.js";

const PET_SOURCES = {
  "codex.pet.redpanda": codexRedPandaGif,
  "claude.buddy.default": claudeBuddyGif,
  "dsh.pet.whale": dshWhaleGif,
};

const params = new URLSearchParams(window.location.search);
// ?capture=1 shows the watch alone, never reads live Bridge data and freezes
// animations on their first frame, for scripts/capture-readme.py.
const CAPTURE = params.get("capture") === "1";
const INITIAL_SCENE = SCENES.some((scene) => scene.id === params.get("scene")) ? params.get("scene") : "home";

/** Decodes every GIF frame (composited) so the pets animate like lv_gif; falls back to the first frame. */
async function loadPet(url) {
  if (typeof ImageDecoder !== "undefined") {
    const blob = await (await fetch(url)).blob();
    const decoder = new ImageDecoder({ data: blob.stream(), type: "image/gif" });
    await decoder.tracks.ready;
    const count = decoder.tracks.selectedTrack.frameCount;
    const frames = [];
    const durations = [];
    for (let frameIndex = 0; frameIndex < count; frameIndex += 1) {
      const { image } = await decoder.decode({ frameIndex });
      durations.push(Math.max(20, (image.duration ?? 100_000) / 1000));
      frames.push(await createImageBitmap(image));
      image.close();
    }
    decoder.close();
    return { frames, durations, width: frames[0].width, height: frames[0].height };
  }
  const image = new Image();
  image.src = url;
  await image.decode();
  return { frames: [image], durations: [1000], width: image.naturalWidth, height: image.naturalHeight };
}

function pointerPosition(canvas, event) {
  const bounds = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - bounds.left) / bounds.width) * WATCH_SIZE,
    y: ((event.clientY - bounds.top) / bounds.height) * WATCH_SIZE,
  };
}

export function App() {
  const [state, dispatch] = useReducer(reduceSimulator, INITIAL_SCENE, createSceneState);
  const canvasRef = useRef(null);
  const pointerStart = useRef(null);
  const pressedButtons = useRef(new Set());
  const holdTimer = useRef(null);
  const hardwareChordActive = useRef(false);
  const [pets, setPets] = useState({});
  const [fontsReady, setFontsReady] = useState(false);
  const [snapshotMode, setSnapshotMode] = useState("demo");
  const ready = fontsReady && Object.keys(pets).length === Object.keys(PET_SOURCES).length;

  useEffect(() => {
    if (CAPTURE) return undefined;
    let disposed = false;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const response = await fetch("/api/watch-snapshot", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error(`Bridge snapshot failed (${response.status})`);
        const snapshot = parseWatchDataSnapshot(await response.json());
        if (!disposed) {
          dispatch({ type: "snapshot.apply", snapshot });
          setSnapshotMode("live");
        }
      } catch {
        // Never present fallback fixtures as live Bridge data.
        if (!disposed) setSnapshotMode((current) => current === "live" ? "stale" : current);
      }
    };
    void refresh();
    const interval = window.setInterval(refresh, 5000);
    return () => {
      disposed = true;
      controller.abort();
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    Object.entries(PET_SOURCES).forEach(([assetId, url]) => {
      loadPet(url)
        .then((pet) => { if (!disposed) setPets((current) => ({ ...current, [assetId]: pet })); })
        .catch(() => { if (!disposed) setPets((current) => ({ ...current, [assetId]: { frames: [], durations: [], width: 0, height: 0 } })); });
    });
    Promise.all([
      document.fonts.load('16px "VibeMontserrat"'),
      document.fonts.load('22px "Noto Sans SC"', "示例"),
    ]).finally(() => { if (!disposed) setFontsReady(true); });
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!context) return undefined;
    const scale = Math.max(1, Math.round(window.devicePixelRatio || 1));
    if (canvas.width !== WATCH_SIZE * scale) {
      canvas.width = WATCH_SIZE * scale;
      canvas.height = WATCH_SIZE * scale;
    }
    let frame = 0;
    const draw = (time) => {
      context.setTransform(scale, 0, 0, scale, 0, 0);
      renderWatch(context, state, pets, time, { freezePets: CAPTURE });
      if (!CAPTURE && (state.screen === "home" || state.screen === "recording")) {
        frame = requestAnimationFrame(draw);
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [fontsReady, pets, state]);

  useEffect(() => {
    if (state.screen !== "recording" || CAPTURE) return undefined;
    const interval = window.setInterval(() => dispatch({ type: "recording.tick" }), 1000);
    return () => window.clearInterval(interval);
  }, [state.screen]);

  useEffect(() => {
    if (state.screen !== "processing") return undefined;
    const timeout = window.setTimeout(() => dispatch({ type: "recording.processed", draft: state.asrDraft }), 1450);
    return () => window.clearTimeout(timeout);
  }, [state.asrDraft, state.screen]);

  useEffect(() => {
    if (state.petReaction !== "happy") return undefined;
    const timeout = window.setTimeout(() => dispatch({ type: "pet.settle" }), 1200);
    return () => window.clearTimeout(timeout);
  }, [state.petReaction, state.petReactionCount]);

  useEffect(() => {
    if (!state.exitToNativeHomeRequested) return undefined;
    const timeout = window.setTimeout(() => dispatch({ type: "native_home.acknowledge" }), 1500);
    return () => window.clearTimeout(timeout);
  }, [state.exitToNativeHomeRequested]);

  useEffect(() => {
    const onKeyDown = (event) => {
      const key = event.key.toLowerCase();
      if ((key === "a" || key === "b") && !event.repeat) updateHardwareButton(key, true);
    };
    const onKeyUp = (event) => {
      const key = event.key.toLowerCase();
      if (key === "a" || key === "b") updateHardwareButton(key, false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, []);

  const onPointerDown = (event) => {
    pointerStart.current = pointerPosition(event.currentTarget, event);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  // The firmware's updateTouchGesture(): swipes first, then a tap at the press point.
  const onPointerUp = (event) => {
    const start = pointerStart.current;
    pointerStart.current = null;
    if (!start) return;
    const end = pointerPosition(event.currentTarget, event);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const swipeDown = dy > 55 && dy > Math.abs(dx);
    const swipeUp = dy < -55 && -dy > Math.abs(dx);
    if ((state.screen === "approval" || state.screen === "question") && swipeDown) {
      dispatch({ type: "drawer.pull_down" });
      return;
    }
    if (state.screen === "notifications" && swipeUp) return dispatch({ type: "drawer.pull_up" });
    if (state.screen === "settings" && swipeDown) return dispatch({ type: "drawer.pull_down" });
    if (state.screen === "home" && Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy)) {
      return dispatch({ type: "provider.swipe", direction: dx < 0 ? "left" : "right" });
    }
    if (state.screen === "home" && start.y <= 30 && swipeDown) return dispatch({ type: "drawer.pull_down" });
    if (state.screen === "home" && start.y >= 436 && swipeUp) return dispatch({ type: "drawer.pull_up" });
    const usesSwipe = state.screen === "home" || state.screen === "notifications" || state.screen === "settings";
    if (usesSwipe && (Math.abs(dx) >= 18 || Math.abs(dy) >= 18)) return;
    const nextEvent = eventForTap(state, start.x, start.y, canvasRef.current?.getContext("2d"));
    if (nextEvent) dispatch(nextEvent);
  };

  const updateHardwareButton = (button, pressed) => {
    if (pressed) {
      pressedButtons.current.add(button);
    } else {
      const wasChord = hardwareChordActive.current;
      pressedButtons.current.delete(button);
      if (!wasChord) dispatch({ type: button === "a" ? "shoulder.left" : "shoulder.right" });
      if (pressedButtons.current.size === 0) hardwareChordActive.current = false;
    }
    if (pressedButtons.current.has("a") && pressedButtons.current.has("b")) {
      hardwareChordActive.current = true;
      window.clearTimeout(holdTimer.current);
      holdTimer.current = window.setTimeout(() => dispatch({ type: "shoulder.ab_hold" }), 700);
    } else {
      window.clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
  };

  const activeScene = useMemo(() => {
    const byScreen = { recording: "voice", processing: "voice", asr_review: "voice-review" };
    return byScreen[state.screen] ?? state.screen;
  }, [state.screen]);

  const watch = (
    <section className="watch-stage" aria-label="466 by 466 StopWatch prototype" data-ready={ready ? "true" : "false"}>
      <div className="watch-body">
        <canvas
          ref={canvasRef}
          width={WATCH_SIZE}
          height={WATCH_SIZE}
          aria-label={`${state.screen} screen, ${state.currentProvider} selected`}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
        />
      </div>
      {!CAPTURE && (
        <div className="hardware-buttons" aria-label="Simulated physical shoulder buttons">
          <button
            type="button"
            className="hardware-a"
            onPointerDown={() => updateHardwareButton("a", true)}
            onPointerUp={() => updateHardwareButton("a", false)}
            onPointerCancel={() => {
              pressedButtons.current.delete("a");
              window.clearTimeout(holdTimer.current);
            }}
          >A</button>
          <button type="button" className="hardware-chord" onClick={() => dispatch({ type: "shoulder.ab_hold" })}>
            Hold A + B for native home
          </button>
          <button
            type="button"
            className="hardware-b"
            onPointerDown={() => updateHardwareButton("b", true)}
            onPointerUp={() => updateHardwareButton("b", false)}
            onPointerCancel={() => {
              pressedButtons.current.delete("b");
              window.clearTimeout(holdTimer.current);
            }}
          >B</button>
        </div>
      )}
    </section>
  );

  if (CAPTURE) return <main className="capture-shell">{watch}</main>;

  return (
    <main className="prototype-shell">
      <section className="prototype-copy" aria-labelledby="prototype-title">
        <p className="eyebrow">M5STACK STOPWATCH · VIBE BRIDGE</p>
        <h1 id="prototype-title">Round-screen interaction simulator</h1>
        <p>
          Pick a screen below or drive it like the watch: A / B (or the keys A and B) are the left and right
          shoulders, swipe sideways to change provider, pull down from the top edge for notifications and up from
          the bottom edge for settings. Tap rows, choices and buttons.
        </p>
        <nav className="scene-picker" aria-label="Screens">
          {SCENES.map((scene) => (
            <button
              key={scene.id}
              type="button"
              aria-pressed={activeScene === scene.id}
              onClick={() => dispatch({ type: "scene.set", scene: scene.id })}
            >{scene.label}</button>
          ))}
        </nav>
        <dl className="state-readout" aria-label="Current simulator state">
          <div><dt>Data</dt><dd>{snapshotMode}</dd></div>
          <div><dt>Screen</dt><dd>{state.screen.replace("_", " ")}</dd></div>
          <div><dt>Provider</dt><dd className={`provider-${state.currentProvider}`}>{state.currentProvider}</dd></div>
          <div><dt>Last action</dt><dd>{state.lastAction.replaceAll("_", " ")}</dd></div>
        </dl>
      </section>
      {watch}
    </main>
  );
}
