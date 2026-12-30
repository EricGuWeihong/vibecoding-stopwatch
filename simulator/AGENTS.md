# Prototype Instructions

Run the local server yourself and open the preview in the browser available to this environment. Do not give the user server-start instructions when you can run it.

Before making substantial visual changes, use the Product Design plugin's `get-context` skill when the visual source is unclear or no longer matches the current goal. When the user gives durable prototype-specific design feedback, preferences, or decisions, record them in `AGENTS.md`.

When implementing from a selected generated mock, treat that image as the source of truth for layout, component anatomy, density, spacing, color, typography, visible content, and hierarchy.

## Durable StopWatch prototype decisions

- Render the watch at its native 466×466 round-screen coordinate system and preserve the pure-black AMOLED base.
- The firmware UI (`firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/`) is the source of truth for layout, colour, type and behaviour; the simulator copies it (`src/watchRenderer.js` mirrors each `build*()`). Change the firmware first, then sync here. Older mockups under `docs/ui/mockups/` are history only.
- Shoulder actions are fixed spatially: left yellow and right green, with thick curved rails and context-sensitive text. They must never use Codex blue or Claude orange.
- Provider switching is the firmware's stack of three overlapping capsules (Codex white, Claude orange, DSH blue); only the selected one is on top and carries its name. Unread items show as the "n NEW" capsule under the pet.
- Home quota arcs encode remaining availability with provider color and consumed capacity with light gray. Do not fabricate percentages when the provider has no reliable quota.
- Status colour is about status, not source: red error, orange waiting on the wearer, green finished, blue running/info; the source is grey text.
- Demo data and screenshots use neutral, made-up content only (no real session names, people, companies or paths).
- Simultaneous long press A+B is a global escape to the native StopWatch menu and is not shown persistently on every screen.
- The simulator must import the shared state/reducer from `../shared/watch-ui/`; `src/simState.js` only adds firmware-local behaviour on top and must not fork the shared transitions.

Build app UI in `src/`. Keep `.openai/hosting.json`, `worker/index.js`, `scripts/prepare-sites-build.mjs`, and `tests/sites-worker.test.mjs` intact so the same local prototype can be handed to Sites. Before a Sites handoff, run `npm run build` and `npm run test:sites`; the build must leave `dist/client/index.html`, `dist/server/index.js`, and `dist/.openai/hosting.json`.
