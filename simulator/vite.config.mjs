import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { discoverSelectedCodexPet } from "../bridge/src/config/codex-pet-profile.ts";
import { LiveWatchSnapshotSource } from "../bridge/src/service/live-watch-snapshot.ts";
import { createReadStream } from "node:fs";
import { existsSync } from "node:fs";

const bundledCodex = "/Applications/ChatGPT.app/Contents/Resources/codex";
const codexOptions = existsSync(bundledCodex)
  ? { executable: bundledCodex, requestTimeoutMs: 12_000 }
  : { requestTimeoutMs: 12_000 };

function liveWatchDataPlugin() {
  const source = new LiveWatchSnapshotSource({ codexOptions });

  return {
    name: "vibecoding-live-watch-data",
    configureServer(server) {
      server.middlewares.use("/api/watch-snapshot", async (request, response, next) => {
        if (request.method !== "GET") return next();
        try {
          const snapshot = await source.load();
          response.statusCode = 200;
          response.setHeader("Content-Type", "application/json; charset=utf-8");
          response.setHeader("Cache-Control", "no-store");
          response.end(JSON.stringify(snapshot));
        } catch (error) {
          response.statusCode = 503;
          response.setHeader("Content-Type", "application/json; charset=utf-8");
          response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Discovery failed" }));
        }
      });
      server.middlewares.use("/api/codex-pet-sprite", async (request, response, next) => {
        if (request.method !== "GET") return next();
        const pet = await discoverSelectedCodexPet().catch(() => null);
        if (!pet) {
          response.statusCode = 404;
          response.end();
          return;
        }
        response.statusCode = 200;
        response.setHeader("Content-Type", "image/webp");
        response.setHeader("Cache-Control", "no-store");
        createReadStream(pet.spritePath).pipe(response);
      });
    },
  };
}

export default defineConfig({
  build: {
    outDir: "dist/client",
  },
  optimizeDeps: {
    include: ["react", "react-dom/client"],
  },
  server: {
    host: "127.0.0.1",
    allowedHosts: ["terminal.local"],
    fs: {
      allow: [path.resolve(process.cwd(), "..")],
    },
    warmup: {
      clientFiles: ["./src/main.jsx"],
    },
  },
  plugins: [react(), liveWatchDataPlugin()],
});
