import { useEffect, useReducer, useRef, useState } from "react";

import {
  createDemoWatchUiState,
  parseWatchDataSnapshot,
  reduceWatchUi,
} from "../../shared/watch-ui/index.ts";
import claudeBuddyUrl from "./assets/claude-buddy.png";
import { eventForTap, renderWatch } from "./watchRenderer.js";

const CANVAS_SIZE = 466;

function pointerPosition(canvas, event) {
  const bounds = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - bounds.left) / bounds.width) * CANVAS_SIZE,
    y: ((event.clientY - bounds.top) / bounds.height) * CANVAS_SIZE,
  };
}

export function App() {
  const [state, dispatch] = useReducer(reduceWatchUi, undefined, createDemoWatchUiState);
  const canvasRef = useRef(null);
  const pointerStart = useRef(null);
  const pressedButtons = useRef(new Set());
  const holdTimer = useRef(null);
  const hardwareChordActive = useRef(false);
  const [petImages, setPetImages] = useState({});
  const [snapshotMode, setSnapshotMode] = useState("demo");

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const response = await fetch("/api/watch-snapshot", {
          cache: "no-store",
          signal: controller.signal,
        });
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
    const assets = {
      "claude.buddy.default": claudeBuddyUrl,
    };
    const codexAssetId = state.providers.codex.pet.assetId;
    assets[codexAssetId] = codexAssetId.startsWith("codex.pet.custom.")
      ? `/api/codex-pet-sprite?v=${encodeURIComponent(codexAssetId)}`
      : "/src/assets/codex-pet.png";
    Object.entries(assets).forEach(([assetId, url]) => {
      const image = new Image();
      image.src = url;
      image.onload = () => setPetImages((current) => ({ ...current, [assetId]: image }));
    });
  }, [state.providers.codex.pet.assetId]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!context) return undefined;
    let frame = 0;
    const draw = (time) => {
      renderWatch(context, state, petImages, time);
      if (state.screen === "recording" || state.screen === "processing" || state.petReaction === "happy") {
        frame = requestAnimationFrame(draw);
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [petImages, state]);

  useEffect(() => {
    if (state.screen !== "recording") return undefined;
    const interval = window.setInterval(() => dispatch({ type: "recording.tick" }), 1000);
    return () => window.clearInterval(interval);
  }, [state.screen]);

  useEffect(() => {
    if (state.screen !== "processing") return undefined;
    const timeout = window.setTimeout(
      () => dispatch({ type: "recording.processed", draft: state.asrDraft }),
      1450,
    );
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

  const onPointerUp = (event) => {
    const start = pointerStart.current;
    pointerStart.current = null;
    if (!start) return;
    const end = pointerPosition(event.currentTarget, event);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if (state.screen === "notifications" && dy < -55 && Math.abs(dy) > Math.abs(dx)) {
      dispatch({ type: "drawer.pull_up" });
      return;
    }
    if (state.screen === "settings" && dy > 55 && Math.abs(dy) > Math.abs(dx)) {
      dispatch({ type: "drawer.pull_down" });
      return;
    }
    if (state.screen === "home" && Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy)) {
      dispatch({ type: "provider.swipe", direction: dx < 0 ? "left" : "right" });
      return;
    }
    if (start.y < 90 && dy > 55) {
      dispatch({ type: "drawer.pull_down" });
      return;
    }
    if (start.y > 365 && dy < -55) {
      dispatch({ type: "drawer.pull_up" });
      return;
    }
    const nextEvent = eventForTap(state, end.x, end.y);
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

  return (
    <main className="prototype-shell">
      <section className="prototype-copy" aria-labelledby="prototype-title">
        <p className="eyebrow">M5STACK STOPWATCH · VIBE BRIDGE</p>
        <h1 id="prototype-title">Round-screen interaction simulator</h1>
        <p>
          Swipe between Codex and Claude, pull down for approval notification history, or pull up
          for settings. The left shoulder opens Task; the right shoulder starts Voice.
        </p>
        <dl className="state-readout" aria-label="Current simulator state">
          <div><dt>Data</dt><dd>{snapshotMode}</dd></div>
          <div><dt>Screen</dt><dd>{state.screen.replace("_", " ")}</dd></div>
          <div><dt>Provider</dt><dd className={`provider-${state.currentProvider}`}>{state.currentProvider}</dd></div>
          <div><dt>Last action</dt><dd>{state.lastAction.replaceAll("_", " ")}</dd></div>
        </dl>
      </section>

      <section className="watch-stage" aria-label="466 by 466 StopWatch prototype">
        <div className="watch-body">
          <canvas
            ref={canvasRef}
            width={CANVAS_SIZE}
            height={CANVAS_SIZE}
            aria-label={`${state.screen} screen, ${state.currentProvider} selected`}
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
          />
        </div>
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
          <button
            type="button"
            className="hardware-chord"
            onClick={() => dispatch({ type: "shoulder.ab_hold" })}
          >Hold A + B for native home</button>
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
      </section>
    </main>
  );
}
