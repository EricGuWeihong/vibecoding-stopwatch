# Prototype Instructions

Run the local server yourself and open the preview in the browser available to this environment. Do not give the user server-start instructions when you can run it.

Before making substantial visual changes, use the Product Design plugin's `get-context` skill when the visual source is unclear or no longer matches the current goal. When the user gives durable prototype-specific design feedback, preferences, or decisions, record them in `AGENTS.md`.

When implementing from a selected generated mock, treat that image as the source of truth for layout, component anatomy, density, spacing, color, typography, visible content, and hierarchy.

## Durable StopWatch prototype decisions

- Render the watch at its native 466×466 round-screen coordinate system and preserve the pure-black AMOLED base.
- The selected visual references are `docs/ui/mockups/round-3/*-final.png`; do not introduce a new layout or visual language without a new user decision.
- Shoulder actions are fixed spatially: left yellow and right green, with thick curved rails and context-sensitive text. They must never use Codex blue or Claude orange.
- Provider switching and attention counts are one adjacent compact switch. Only the current provider shows its full brand-color label; the inactive provider is represented solely by its brand-color attention-number pill. Codex active is `Codex` + orange number, while Claude active is blue number + `Claude`. Counts remain attached to providers when selection changes.
- Home quota arcs encode remaining availability with provider color and consumed capacity with light gray. Do not fabricate percentages when the provider has no reliable quota.
- Voice recording uses the StopWatch-style center-out radial Audio.FFT with thicker separated rays. ASR review uses direct text with a scrollbar, not a text card.
- The top task drawer aggregates both providers: provider color rail on the left, red/yellow/green status text on the right. Keep four visible rows at most.
- Simultaneous long press A+B is a global escape to the native StopWatch menu and is not shown persistently on every screen.
- The simulator must import the shared state/reducer from `../shared/watch-ui/`; do not maintain a second divergent mock state machine.

Build app UI in `src/`. Keep `.openai/hosting.json`, `worker/index.js`, `scripts/prepare-sites-build.mjs`, and `tests/sites-worker.test.mjs` intact so the same local prototype can be handed to Sites. Before a Sites handoff, run `npm run build` and `npm run test:sites`; the build must leave `dist/client/index.html`, `dist/server/index.js`, and `dist/.openai/hosting.json`.
