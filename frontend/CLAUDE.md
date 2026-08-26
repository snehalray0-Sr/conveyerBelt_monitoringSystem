# ConveyorPulse — Frontend (`frontend/`)

Scope: this file only covers frontend conventions — how to write React/TS/UI
code in this folder. For the hardware, the firmware state machine, and the
full WebSocket JSON contract (message types, envelope fields, thresholds,
etc.), read the root `CLAUDE.md` first — this file assumes you already know
that contract and does not repeat it. Root also has the response
conventions (plain text answers, no unsolicited files) — those still apply
here.

## What this app is
A single-page real-time dashboard (no routing) for a table-top predictive
maintenance demo rig. One WebSocket connection streams sensor telemetry
from an ESP32; this app renders it as live stat tiles, time-series charts,
a trip/fault banner, a fault replay view, and (slot reserved) a Three.js
3D digital twin of the belt/pulley. There is no backend REST API to speak
of yet — almost everything is driven off the socket.

## Stack
- **React 19** + **TypeScript**, built with **Vite**.
- **Tailwind CSS v4** (via `@tailwindcss/vite`, not a `tailwind.config.js` —
  config lives in `src/index.css`).
- **shadcn/ui** (`components.json`, style `radix-nova`, base color
  `neutral`, icon library `lucide`). Primitives come from `radix-ui`.
- **recharts** for the time-series charts.
- **three.js** for the digital twin (not built yet — see App.tsx's
  reserved slot comment).
- Path alias: `@/*` → `src/*` (set in both `vite.config.ts` and
  `tsconfig.app.json`). Always import via `@/...`, never relative
  `../../` chains.

## Folder layout
```
src/
├── App.tsx                 # page assembly only — no logic, just layout + wiring
├── main.tsx                 # React root mount
├── index.css                 # Tailwind v4 config + design tokens (colors, etc.)
├── hooks/
│   ├── useTelemetrySocket.ts # THE data layer — owns the WebSocket, parses
│   │                          # every message type, keeps ring buffers,
│   │                          # exposes one big state object to App.tsx
│   └── useEventLog.ts        # derives a human-readable event feed from
│                              # rig state / trips / warnings
├── lib/
│   ├── telemetry-types.ts    # TypeScript types mirroring the wire contract
│   ├── mockTelemetry.ts      # fake telemetry generator for offline demo/dev
│   └── utils.ts               # cn() helper, misc small utils
└── components/
    ├── ui/                   # shadcn primitives (generated — see below)
    └── dashboard/             # app-specific components, one concern each
```

## Component conventions (already established — keep following these)
- **One component, one file, named export**, e.g.
  `export function StatCard(...)`. File name matches the component name.
- Every component file opens with a **short comment block** explaining
  what the component is for and any non-obvious context (see
  `StatCard.tsx` / `App.tsx` for the pattern to match). Keep doing this —
  it's part of the house style, not optional polish.
- Props go through a named `interface XProps` above the component, with
  JSDoc comments on any prop whose meaning isn't obvious from its name
  alone (see `StatCard`'s `warnThreshold` / `isActiveWarning` for the
  level of detail expected).
- `App.tsx` stays a pure layout/wiring file — it destructures state from
  the hooks and passes props down. Don't put derived state, calculations,
  or side effects directly in `App.tsx`; that belongs in a hook or a
  small helper in `lib/`.
- Style with Tailwind utility classes directly in JSX; use `cn()` from
  `@/lib/utils` to merge conditional classes. Don't hand-write CSS files.

## shadcn — use it for everything UI-shaped
Before building any UI primitive (button, card, dialog, tabs, badge,
tooltip, progress bar, switch, etc.) by hand, check whether a shadcn
component already covers it — either already installed in
`components/ui/` or available to add. Default to shadcn over a custom
implementation or another component library.

- To add a new primitive: `npx shadcn@latest add <component>` from
  `frontend/`. This respects `components.json` (aliases, style, base
  color) and drops the file straight into `src/components/ui/`.
- Already installed: `alert`, `badge`, `button`, `card`, `chart` (the
  recharts wrapper), `dialog`, `hover-card`, `progress`, `scroll-area`,
  `separator`, `switch`, `tabs`, `tooltip`.
- Compose dashboard-specific components (`components/dashboard/*`) out of
  these primitives rather than reaching for raw `<div>` soup or a new
  dependency. If a shadcn primitive doesn't quite fit, prefer wrapping/
  extending it over replacing it.
- Icons: `lucide-react` only, consistent with `iconLibrary: "lucide"` in
  `components.json`.

## React hooks — keep it simple, comment anything that isn't
This codebase is a team project and not everyone reading it is deeply
fluent in React, so hook usage is intentionally conservative:

- **Default to no hooks.** Plain functions, derived-on-render values
  (`const percent = value / threshold * 100`), and simple prop drilling
  are all preferred over reaching for `useMemo`, `useCallback`,
  `useReducer`, `useContext`, `useRef`, or custom hooks that wrap other
  hooks — unless there's a concrete, real reason (e.g. "this genuinely
  needs to persist across renders without re-triggering effects", "this
  is measurably re-rendering too much").
- **`useState`/`useEffect` are fine** for the ordinary cases (local UI
  state, subscribing to the WebSocket on mount) — these aren't the
  "complex" hooks this rule is about.
- **If a more complex hook is genuinely necessary** (the WebSocket layer
  in `useTelemetrySocket.ts` is the one place in this app where that's
  true), it MUST carry a comment directly above it explaining:
  1. **Why** this hook is needed here instead of a simpler approach.
  2. **How** it works — what triggers it, what it depends on, and what
     would break if the dependency array or logic were wrong.
  Write this for a reader who knows React basics but not its sharper
  edges — spell out things like "this only re-runs when X changes"
  rather than assuming it's obvious.
- Never introduce a hook purely for idiom/performance-purity reasons
  (e.g. wrapping a cheap render-time calculation in `useMemo` "just in
  case") — that's exactly the complexity this rule exists to avoid.
- When in doubt, ask: could this be a plain variable or a plain function
  instead of a hook? If yes, do that.

## Comments — err on the side of too many
Write comments generously through this codebase, not just on hooks:
- Every non-trivial function or component: a short comment on what it
  does and why it exists.
- Any calculation that isn't immediately obvious (percentages, threshold
  comparisons, buffer/ring-buffer indexing, dedupe logic, anything
  touching `seq`/`chunk` ordering from the wire contract): comment the
  reasoning, not just a restatement of the code.
- Any place this frontend depends on a firmware/backend contract detail
  (e.g. "thresholds only arrive once, on HELLO/CALIBRATION_LOCKED", "seq
  is used to dedupe EMERGENCY_TRIP's two copies") — comment it inline
  even if it's also documented in root `CLAUDE.md`, so the file is
  self-explanatory without cross-referencing.
- Prefer a few extra sentences of comment over a clever one-liner that
  needs explaining later.

## UI/visual direction
Target: **professional, industry-grade SCADA/monitoring software** —
think the seriousness of a real industrial dashboard — but rendered in a
**modern, minimalistic** visual language, not a dense legacy-SCADA look.
Concretely:
- Calm, neutral base palette (shadcn `neutral` base color) with color used
  sparingly and meaningfully: red = trip/danger, amber = advisory
  warning, otherwise stay muted/neutral. Don't decorate with color that
  doesn't carry status meaning.
- Generous whitespace, clear grouping via `Card`, restrained typography
  (the existing `font-mono tabular-nums` treatment for live numeric
  readouts is intentional — keep using it so numbers don't jitter
  visually as they update).
- Every screen should read as trustworthy at a glance — a judge or
  operator should be able to tell rig health from across the room, then
  drill in with hover/detail views (see `StatCard`'s `HoverCard` pattern)
  for specifics.
- Avoid gratuitous animation/motion; state changes (trip, warning) can
  use color/ring/border changes (see `StatCard`'s `ring-2
  ring-destructive` on danger) rather than flashy transitions.
- Reuse existing patterns (stat tiles, reference lines on charts, banner
  for trips) rather than inventing a new visual idiom per feature.

## When adding a new dashboard feature
1. Add/extend types in `lib/telemetry-types.ts` if it touches wire data.
2. Surface new state from `useTelemetrySocket.ts` (or a new small hook,
   commented per the rule above, if it truly needs its own).
3. Build the UI out of shadcn primitives inside `components/dashboard/`.
4. Wire it into `App.tsx` as a prop-driven addition — don't add logic
   there.
5. Comment as you go, per the rules above — don't leave that for later.
