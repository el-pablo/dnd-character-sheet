# D&D Battle Map — Design

**Status: DESIGN ONLY — not built, not deployed.** Written 28 Nov 2026. The build starts only after Paul approves this design. No app code has been written for maps and nothing has been deployed to staging or production for this feature.

**Scope decided by Paul, 28 Nov 2026 (walked through one by one):**

| Phase | Decision |
|---|---|
| 1. Static map — upload an image, grid overlay with size/offset calibration, pan and zoom | **YES** |
| 2. Tokens — the six party characters as tokens, drag to move with grid snap, sizes for large creatures | **YES, each player moves their own token** |
| 3. Combat integration — foes as tokens, turn highlighting, HP bars on tokens | **NO for now** |
| 4. Fog of war + player view — DM reveals areas, players see only revealed parts | **NO for now** |
| 5. Extras — ruler, AoE templates, pings | **Ruler YES; AoE templates NO; pings NO** |
| Sync | **True live dragging** (realtime service, not polling) |

**And Paul's standing instruction: he will want ALL of these eventually, so design with them in mind.** This document builds only the scope above, but the state shape, module boundaries and realtime channel are designed so combat integration, fog of war, AoE templates and pings can be added later without rework. Section 8 spells out, per deferred feature, what is ready and what will still be hard.

**What "Maps" means here:** a 2D top-down battle map. Upload a map image, lay a grid over it, drop tokens for the party, move them around, measure with a ruler. It is NOT Foundry's walls-and-lighting engine — that stays out of scope permanently.

**Ground rules for the build (from the sheet's history):** staging first, independent UI-only test suite, two-browser proof, promote only the exact tested build. Production currently holds a live combat encounter (Pam rolled 20, waiting for initiative) and the six real characters — the map build must not touch them.

---

## 1. Architecture

### 1.1 Where the map code lives

The sheet was refactored on 27 Nov 2026 into small modules (`index.html` is 74 lines; `js/storage.js`, `js/constants.js`, `js/util.js`, `js/characters.js`, `js/dice.js`, `js/foundry.js`, `js/render.js`, `js/combat.js`, `js/bindings.js`, `js/cloud.js`, `js/reference.js`; `data/srd.js`; `api/party.js`, `api/combat.js`, `api/visits.js` sharing `lib/blob-store.js`). Maps follow the same shape — new modules, no rewrites of existing ones.

**New files:**

| File | Job |
|---|---|
| `js/map.js` | Map state and pure logic. The `map.json` shape, grid maths (pixels to feet), token model, ownership rules, ruler maths. No DOM, no network — testable on its own. |
| `js/map-render.js` | The Maps view. Renders the map image, grid overlay, tokens and ruler; handles pan/zoom and pointer dragging; renders the DM view and the player view from the same state (see §1.3). |
| `js/map-sync.js` | Map sync. Saves `map.json` to the cloud (debounced POST, rev counter, dirty flag — the same pattern `js/cloud.js` uses for combat), polls for other browsers' changes, and owns the realtime transport (see §3). |
| `js/realtime.js` | Transport abstraction. One interface (`connect`, `publish`, `on`, `status`) with two implementations behind it: `PollTransport` (the existing 4-second poll) and `AblyTransport` (true live dragging). The map code never talks to Ably directly — it talks to this interface, so the transport can be swapped without touching the map. |
| `api/map.js` | GET / POST `map.json` in the Blob store. Mirrors `api/combat.js`: same CORS, validation, sanitising, size cap, error mapping, reusing `lib/blob-store.js`. |
| `api/map-image.js` | Map image upload. Validates type/size, stores the image as a separate blob, returns its URL. Also deletes an image blob when its map is replaced or deleted. |
| `api/realtime-token.js` | Mints short-lived Ably tokens for browsers. The Ably root key lives only here (server-side, from a Vercel environment variable) and never reaches a browser. |

**Changed files (wiring only):**

| File | Change |
|---|---|
| `index.html` | Add a "🗺 Maps" button in the toolbar next to "Party Roster", a `<main id="viewMap">` element, and `<script>` tags for the four new JS files (in document order, after `js/cloud.js`). |
| `js/bindings.js` | Wire the Maps button to `openMap()`. Nothing else. |
| `js/storage.js` | Three new keys (see §1.2). No existing key changes. |
| `css/style.css` | Map styles (map canvas, tokens, grid, ruler, DM/player banners). |

**Modules the map code must NOT touch:** `js/cloud.js` party sync (`save` / `serverSave`), `js/combat.js` (tracker, initiative flow, fight mode), `js/dice.js` and the roll-mode reset, `api/party.js`, `api/combat.js`, `api/visits.js` (visitor counting), `js/foundry.js`, `js/reference.js`, `js/characters.js` (read-only: the map reads characters, never edits them).

### 1.2 Local storage keys (new, in `js/storage.js`)

| Key | Contents |
|---|---|
| `dnd-map-v1` | Local fallback copy of the map state (same shape as `map.json`), used when the cloud store is absent — staging, offline. Never the source of truth when the cloud is available. |
| `dnd-map-identity-v1` | This browser's chosen identity: `{ charId, name, chosenAt }` — "I am Mwg Drwg". See §4. |
| `dnd-map-dm-v1` | `"1"` when this browser has the "I am the DM" toggle on, else absent. Local only, never synced. |
| `dnd-map-view-v1` | This browser's pan/zoom (`{ zoom, panX, panY }`). Per-browser, never synced — each player views the map at their own zoom. |

### 1.3 One map, two render paths (DM vs player)

`js/map-render.js` renders from one shared state object but through two paths: `renderMapDM(state)` and `renderMapPlayer(state)`. Today, with fog of war off, both paths render the same full map — the split exists so that fog of war later is a change inside the player path (hide unrevealed areas), not a fork of the renderer. The server-side enforcement point for fog is reserved in `api/map.js` (see §7, fog of war). The DM path additionally shows the calibration controls, the image-upload button, the identity/claims panel, and a "DM view" banner; the player path shows a "Player view" banner and the "Which character are you?" picker.

### Diagram 4 — DM vs player rendering split

```mermaid
flowchart TB
  MAPJSON["map.json — one shared state<br/>map, grid, tokens, ruler<br/>+ reserved fog / combat / templates / pings"]
  ENFORCE["api/map.js — the enforcement point<br/>(reserved for fog of war)<br/>Today it only sanitises shape.<br/>When fog ships, it also strips<br/>unrevealed data before sending to players."]
  DM["DM VIEW<br/>Full map, every token<br/>Grid calibration + image upload<br/>Claims panel — release / assign tokens<br/>Fog controls (reserved — greyed out for now)<br/>Can drag any token"]
  PLAYER["PLAYER VIEW<br/>Full map today — fog is OFF<br/>Own token draggable, others locked<br/>Ruler — measure anything<br/>'Which character are you?' picker<br/>When fog ships: unrevealed areas hidden here"]
  MAPJSON --> ENFORCE
  ENFORCE --> DM
  ENFORCE --> PLAYER
```

### Diagram 1 — Module diagram

```mermaid
flowchart TB
  subgraph Browser ["Player's browser — the sheet page"]
    HTML["index.html<br/>toolbar + Maps button<br/>viewMap element"]
    MAP["js/map.js<br/>map state, grid maths<br/>tokens, ownership, ruler"]
    RENDER["js/map-render.js<br/>draws map, grid, tokens<br/>pan, zoom, dragging"]
    SYNCH["js/map-sync.js<br/>saves map.json, polls<br/>rev counter + dirty flag"]
    RT["js/realtime.js<br/>transport interface<br/>poll or Ably behind it"]
    STORE["js/storage.js<br/>map + identity + DM<br/>+ view keys"]
    EXIST["Existing modules — read only<br/>characters, render, combat<br/>dice, cloud, reference"]
  end
  subgraph Server ["Vercel — serverless functions"]
    APIMAP["api/map.js<br/>GET / POST map.json"]
    APIIMG["api/map-image.js<br/>upload + delete images"]
    APITOK["api/realtime-token.js<br/>mints Ably tokens"]
    LIB["lib/blob-store.js<br/>shared Blob plumbing"]
  end
  BLOB[("Blob store dnd-party<br/>map.json + map images")]
  ABLY[("Ably realtime<br/>live drag events")]
  HTML --> RENDER
  RENDER --> MAP
  RENDER --> SYNCH
  SYNCH --> RT
  SYNCH --> STORE
  MAP --> EXIST
  RT --> APIMAP
  RT --> APITOK
  SYNCH --> APIMAP
  RENDER --> APIIMG
  APIMAP --> LIB
  APIIMG --> LIB
  LIB --> BLOB
  APITOK --> ABLY
  RT --> ABLY
```

---

## 2. State shape — `map.json`

One map per party (the group plays one encounter at a time on one map). Stored as `map.json` in the Blob store, next to `party.json` and `combat.json` but as a separate key, so a map save can never overwrite a character save or a combat update. Same `rev` + `updatedAt` discipline as `combat.json`.

```json
{
  "version": 1,
  "rev": 0,
  "updatedAt": "2026-11-28T14:00:00.000Z",
  "name": "Tavern Brawl",
  "map": {
    "image": {
      "url": "https://dnd-party.public.blob.vercel-storage.com/maps/a1b2c3d4.jpg",
      "blobKey": "maps/a1b2c3d4.jpg",
      "width": 2048,
      "height": 1536,
      "bytes": 2457600,
      "format": "jpeg"
    },
    "grid": {
      "sizePx": 40,
      "offsetX": 12,
      "offsetY": 8,
      "feetPerSquare": 5,
      "visible": true
    }
  },
  "tokens": [
    {
      "id": "tok-mwg-01",
      "kind": "character",
      "charId": "char-mwg-drwg",
      "foeId": null,
      "name": "Mwg Drwg",
      "x": 12,
      "y": 7,
      "size": 1,
      "color": "#2e7d32",
      "initials": "MD",
      "ownerVisitorId": "v-9f2c41aa77e04b1c8d3a5f6e",
      "hp": { "current": 74, "max": 74, "temp": 14 },
      "ac": 16,
      "conditions": [],
      "visible": true
    }
  ],
  "ruler": null,
  "dm": { "visitorId": "v-9f2c41aa77e04b1c8d3a5f6e", "claimedAt": "2026-11-28T14:00:00.000Z" },
  "fog": { "enabled": false, "revealed": [] },
  "combat": { "linked": false, "encounterId": null, "turnTokenId": null, "showHpBars": false },
  "templates": [],
  "pings": []
}
```

### Field notes

- **`version`** — the schema version. A future schema change bumps it; older clients ignore fields they do not know, so adding fog/templates/pings later does not break a browser on the current build.
- **`rev`** — monotonic counter, bumped once per local mutation, exactly like `combat.rev`. It is per-browser in origin but ordered by the server's `updatedAt` on ties (same rule as combat).
- **`map.image`** — the uploaded image. `url` is the public Blob URL the browsers load; `blobKey` is the key to delete on replace. `width`/`height`/`bytes`/`format` are recorded at upload so the sheet never has to guess. If `image` is `null`, the Maps view shows an empty state ("Upload a map image, or paste an image URL").
- **`map.grid`** — `sizePx` is pixels per square on the uploaded image at zoom 1; `offsetX`/`offsetY` are pixels from the image's top-left corner to the first grid intersection; `feetPerSquare` is 5 by default; `visible` toggles the grid overlay. See §6 for calibration.
- **`tokens[]`** — one entry per token on the map.
  - `id` is the token's own id (never the character id — a character could in future have more than one token, e.g. a summoned creature).
  - `kind` is `"character"` now; `"foe"` is reserved for combat integration (§7).
  - `charId` links the token to a character in `party.json`. `foeId` is reserved (a future link into `combat.json` foe entries).
  - `x`, `y` are the token's position **in grid squares** (top-left square of the token), as numbers that may be fractional mid-drag and are snapped to whole squares on release. Positions are stored in squares, not pixels — so changing the grid calibration moves the grid under the tokens instead of moving the tokens (§6).
  - `size` is the token's footprint in squares: 1 = Medium, 2 = Large, 3 = Huge, 4 = Gargantuan.
  - `color` / `initials` are display only, derived from the character at token creation (initials from the name; colour picked from a fixed palette by character order).
  - `ownerVisitorId` is the anonymous visitor id (§4) of the browser that claimed this token, or `null` when unclaimed.
  - `hp` / `ac` / `conditions` are **display copies only**. The party (`party.json`) remains the only place HP, AC and conditions are edited. The map refreshes these copies from the party on every party poll, and never writes them back. This mirrors the combat tracker's rule (character HP lives in the party, the tracker only reads it) and avoids two sources of truth for the same number. They are present now so that combat integration later (HP bars on tokens) is wiring up data that already exists.
  - `visible` is reserved for fog of war (§7): `false` would mean "this token is in an unrevealed area".
- **`ruler`** — `null` when the ruler is off, otherwise `{ "from": { "x": 9, "y": 5 }, "to": { "x": 12, "y": 9 }, "by": "v-…", "at": "…" }`. Coordinates are grid squares. The live preview while dragging the ruler is local only (not synced); the finished measurement is published so everyone sees the DM's measurement. See §6.
- **`dm`** — a soft record of who last acted as DM (visitor id + time). It is a hint for display ("DM: Paul's browser"), not a permission — DM authority is a local toggle (§4), not a server-enforced role.
- **RESERVED — `fog`**: `{ "enabled": false, "revealed": [] }`. When fog ships, `revealed` becomes a list of revealed areas, each `{ "id", "shape": "rect" | "polygon", "points": [[x, y], …] }` in grid-square coordinates. The field exists from day one so adding fog means filling in a field, not restructuring the file every browser syncs.
- **RESERVED — `combat`**: `{ "linked": false, "encounterId": null, "turnTokenId": null, "showHpBars": false }`. When combat integration ships, `linked` ties the map to the live encounter in `combat.json`; `turnTokenId` is the token whose turn it is; `showHpBars` turns on the HP bars that the token `hp` copies already carry.
- **RESERVED — `templates`**: AoE templates, each `{ "id", "kind": "circle" | "cone" | "line", "origin": { "x", "y" }, "size": 6, "rotation": 0, "color": "#…", "by": "v-…" }`. Empty until AoE templates ship.
- **RESERVED — `pings`**: each `{ "id", "x", "y", "by": "v-…", "at": "…", "expiresAt": "…" }`. Empty until pings ship.

### What is NOT in `map.json`

- **Pan/zoom** — per-browser, in localStorage (`dnd-map-view-v1`). Each player views the map at their own zoom; syncing it would yank everyone's view whenever one person zooms.
- **Drag-in-progress positions** — live drag events travel over the realtime channel only (see §3). Only the snapped position on release is written to `map.json`. If the channel drops, nothing is lost: the release still saves.
- **Character data** — names, HP, AC are copied from the party at token creation and refreshed from it; the party is never duplicated into `map.json`.

### Server rules (`api/map.js`)

Mirrors `api/combat.js`: max body 256 KB; max 50 tokens; sanitise to known fields only (a client cannot smuggle extra fields into the shared file); `rev` must be a non-negative number; token coordinates must be numbers inside the map bounds (0–200 squares each way — a map bigger than that is a data error); `size` 1–4; image URL must be a Blob URL from this store or `null`. A malformed POST is a 400, not a silent overwrite.

---

## 3. Realtime transport — true live dragging

### 3.1 Recommendation: Ably

| | Ably (free) | Pusher Channels (Sandbox, free) |
|---|---|---|
| Messages | 6,000,000 / month | 200,000 / day |
| Concurrent connections | 200 | 100 |
| Monthly active users | 500 | not stated |
| Max message size | 64 KB | 10 KB |
| Card required | No | No |
| Time limit | None | None |
| Paid entry point | $29 / month (Standard) | $49 / month (Startup) |
| What happens over the free limit | Service degrades (throttled to 1,600 messages/hour until month end). **Never billed on the free tier.** | Not verified — do not rely on it. |

**Why Ably:** at the group's scale both free tiers are far more than enough, but Ably gives more headroom on every axis that matters (monthly allowance, connections, message size), supports token authentication cleanly (the root key never leaves the server), and its free tier degrades instead of billing. A drag event is a tiny message (token id + two numbers, well under 1 KB).

**Cost at the group's scale:** $0. Six players, one map channel, drag events only while someone is actively dragging. Even heavy use — say 1,000 drag events per player per session, six players, four sessions a month — is about 24,000 messages a month against a 6,000,000 allowance (0.4%). The group would have to drag solidly for days to approach the limit. If the limit were ever hit, Ably throttles rather than charging, and the sheet falls back to poll sync (see §3.3) — nobody gets a bill.

**What is needed from Paul (the one account step):**
1. Create a free Ably account at ably.com (email sign-up, no card).
2. Create an app in the Ably dashboard and copy its **API key** (the root key).
3. Hand the key to me through the **secure entry** (never pasted in chat) so I can store it as the Vercel environment variable `ABLY_API_KEY` on the production project (and the staging project, so live dragging can be proven on staging too).
4. That is the only step. No code changes are needed after the key is set — `api/realtime-token.js` mints tokens from it, and browsers connect with those tokens.

**Alternatives considered and rejected:**
- **Faster polling (e.g. every 1 second):** not live, and it burns the Hobby function allowance — six browsers polling once a second is ~500,000 invocations a day against a 1,000,000-a-month allowance. It would also still feel laggy. Rejected honestly: do not call faster polling "live".
- **Self-hosted WebSocket server on Vercel:** Vercel serverless functions cannot hold WebSocket connections on Hobby. There is nowhere to host it for free in this stack.
- **PartyKit:** shut down its hosted platform in October 2026. Not available.
- **Pusher:** a sound second choice (see table). Ably wins on allowance and token auth.

### 3.2 How live dragging works

- One Ably channel per party: `dnd-party-map`. Every browser with the Maps view open subscribes to it.
- Events are **typed** — the event name says what happened, so future features can travel down the same channel without a second service:
  - `token-move` — `{ tokenId, x, y, dragId, by }` (sent throttled, ~15 per second max, while a drag is in progress; `x`/`y` are fractional square coordinates mid-drag).
  - `token-drop` — `{ tokenId, x, y, dragId, by }` (sent once, on release, with the snapped square).
  - `map-updated` — `{ rev }` (sent after a `map.json` save, so other browsers know to re-fetch rather than waiting for their poll).
  - Reserved names, not sent yet: `fog-reveal`, `ping`, `turn-advanced`, `template-added`.
- **Live events are hints, not truth.** A browser receiving `token-move` moves the rendered token on screen and nothing else. The authoritative position is always the snapped position in `map.json`, written on release. If a live event is lost, duplicated, or arrives out of order, the next `map.json` poll corrects it. A live event never writes to localStorage and never bumps `rev`.
- **Drag session id:** every drag mints a `dragId`. Receivers ignore `token-move` events whose `dragId` is older than the last `token-drop` they applied for that token — so a stale event from a superseded drag cannot yank a token back.
- **Throttling:** a browser sends at most ~15 `token-move` events per second while dragging (coalesced: only the latest position in each ~66 ms window is sent). This keeps message counts trivial and makes the motion smooth (15 updates a second is smooth to the eye for a token glide).

### 3.3 When the transport is down — fallback

The poll sync path (see §3.4) is always running underneath. If Ably is unreachable, slow, or the key is not configured, the Maps view shows a plain status line: **"Live dragging off — moves sync within a few seconds."** versus **"Live — dragging is shared instantly."** when it is up.

What degrades, honestly:
- Tokens no longer glide on other screens while you drag. They jump to their new square when you release (the release still saves to `map.json`, and other browsers pick it up on their next poll, within ~4 seconds).
- Nothing else degrades: the map, grid, tokens, ruler, ownership and calibration all work exactly the same. No token is ever lost — the durable save is the poll path, not the live channel.
- If Ably drops **mid-drag**: the drag continues locally (the token follows your finger/mouse on your own screen, because local rendering never depends on the network). On release, the snapped position saves through the poll path. Other browsers see the token jump to its final square within ~4 seconds. When the transport reconnects, the browser re-syncs from `map.json` (the truth) and carries on.

### 3.4 The poll sync underneath (always on)

`js/map-sync.js` mirrors the combat sync in `js/cloud.js`, including the hard-won guards:
- Every map mutation (token drop, claim, grid change, image change, ruler publish) bumps `map.rev` once and queues a debounced (800 ms) POST to `/api/map`.
- While the Maps view is open, each browser polls `/api/map` every 4 seconds (and on tab focus/visibility change); when the view is closed it idles at 15 seconds.
- **Dirty flag (the 27 Nov 2026 lesson):** a browser may only push map state it mutated **in this session**. A stale localStorage copy of the map (from an earlier session, with a higher `rev`) must never overwrite the live shared map on load or on poll — the combat sync had exactly this bug (a stale browser switched fight mode off for everyone) and the fix was a session-local dirty flag. Map sync gets the same flag from day one. A browser that loads while offline never pushes until it has genuinely mutated something in that session.
- **Late-init guard:** no remote state is applied until the load-time reconciliation finishes, so a fresh browser cannot wipe a map someone else just edited while its first fetch was in flight (same race the combat sync hit and fixed).
- **Hung-request guard:** all map fetches go through the same 10-second timeout as party/combat, so a stalled request cannot wedge sync.
- Re-render is deferred while the user is typing (e.g. in the map-name field), so a poll never yanks the view mid-typing.

### Diagram 2 — Data / sync flow

```mermaid
flowchart TB
  A["Player A drags her token<br/>on her phone"]
  B["Player A's browser<br/>token glides locally<br/>live events throttled"]
  C["Ably channel dnd-party-map<br/>typed events: token-move"]
  D["Player B's browser<br/>token glides live<br/>render only, no save"]
  E["Player A releases<br/>token snaps to square<br/>map.rev + 1"]
  F["POST /api/map<br/>map.json saved"]
  G[("Blob store dnd-party<br/>map.json — the truth")]
  H["Player B polls /api/map<br/>every 4 seconds<br/>applies final position"]
  I["Staging: no Blob store<br/>api/map returns 503<br/>localStorage fallback +<br/>paste-an-image-URL"]
  A --> B
  B --> C
  C --> D
  B --> E
  E --> F
  F --> G
  G --> H
  H --> D
  F -.->|"503 on staging"| I
```

### Diagram 3 — Realtime drag sequence

```mermaid
sequenceDiagram
  participant A as Player A (dragging)
  participant Ably as Ably channel
  participant API as Vercel /api/map + Blob
  participant B as Player B (watching)
  A->>A: Starts drag — mints dragId
  A->>Ably: token-move (throttled, ~15/sec)
  Ably->>B: token-move — token glides
  A->>Ably: token-move
  Ably->>B: token-move — token glides
  Note over A,Ably: Transport drops mid-drag
  A->>A: Keeps dragging locally —<br/>nothing freezes
  A->>A: Releases — token snaps to square
  A->>API: POST map.json (rev + 1)
  API->>B: B's 4s poll picks up final position
  Note over Ably,B: Transport reconnects
  B->>API: B re-syncs from map.json (the truth)
```

---

## 4. Per-player token ownership (no logins)

The sheet has no accounts and no logins, and this design does not invent any. Ownership is decided from two things the browser already has, plus one choice the player makes.

### 4.1 Identity

1. **Anonymous visitor id** — every browser already has one: a random id generated once and kept in localStorage (`dnd-visitor-id-v1`, created for the visitor counter on 28 Nov 2026). It is random, not derived from anything personal, and it is the same id the visits feature uses. No name, no IP, no account.
2. **Chosen character** — the first time a browser opens the Maps view, it is asked: **"Which character are you?"** with the six party characters listed. The choice is stored locally (`dnd-map-identity-v1`: `{ charId, name, chosenAt }`). It can be changed from the Maps view ("Play a different character").

### 4.2 Claiming

- When a browser picks "I am Mwg Drwg", it writes `ownerVisitorId = <its visitor id>` onto Mwg's token in `map.json` (a normal map mutation: `rev` + 1, synced like any other). **First claim wins.**
- If Mwg's token is already claimed by a different visitor id, the picker shows "Mwg Drwg is played on another browser" and offers **"Take over"** — a deliberate tap with a confirm ("The other browser may just have cleared its storage. Take over Mwg Drwg?"). Taking over rewrites `ownerVisitorId` to the new browser's id.
- A token with `ownerVisitorId: null` is unclaimed: any browser can claim it by picking that character.
- The **DM** (a local "I am the DM" toggle in the Maps view, stored only in that browser) can move **any** token, and can release a claim (set `ownerVisitorId` to `null`) or assign one, from a small claims panel. The DM toggle is a local choice, not a server role — see §4.3.

### 4.3 Enforcement — and its honest limit

- **In the UI:** a token is draggable in a browser only if (a) the browser's visitor id matches the token's `ownerVisitorId`, or (b) the browser has the DM toggle on. Every other token is shown with a small lock note ("Mwg's token — played on another browser") and cannot be dragged. The ruler and map viewing work for everyone regardless.
- **On the server:** `api/map.js` sanitises shape (valid fields, coordinates inside the map, max 50 tokens) and records `movedBy` on token moves, but it **cannot verify identity** — a request asserts its own visitor id, and a determined person could assert someone else's. So the server check is a tripwire for accidents and malformed data, not security.
- **Stated plainly:** ownership is a social contract enforced in the interface, not access control. Anyone who opens the page can open their browser's developer tools and move any token. For a group of six friends around a table, that is the right trade-off — real logins would be a bigger burden than the problem they solve. This limit must be stated in the sheet's own UI ("Token ownership is enforced in this browser only — there are no accounts") so nobody mistakes it for security.

### 4.4 Edge cases

| Case | Behaviour |
|---|---|
| Reload | Identity and visitor id persist in localStorage; the claim persists in `map.json`. Reloading keeps ownership. |
| localStorage cleared | The browser gets a new visitor id and looks like a new person. Its old claim still points at the old id, so it re-claims with "Take over" (or the DM releases it). Nothing is lost — the token and its position are untouched. |
| Two browsers claim the same character | First claim wins in `map.json` (rev-ordered; a simultaneous claim resolves by last write, and both browsers converge on it at the next poll). The loser is told the character is already played elsewhere and can take over deliberately. |
| Two browsers, same character, both open | Both can view the map. Only the claim holder can drag that token. |
| DM moves any token | Allowed by the DM toggle. The move is recorded with `movedBy` (the DM's visitor id) so it is visible in the map's change note. |
| Browser with no identity chosen | Can view the map and use the ruler, but cannot drag any token (unless it turns the DM toggle on). The picker is offered, not forced. |
| Character deleted from the party | Its token stays on the map marked "unlinked" (the `charId` no longer matches a character). Only the DM can drag or delete it. |
| Token dragged off the map | Coordinates are clamped to the map bounds (0–200 squares) on drop, server-side as well as in the UI. |
| Owner and DM drag the same token at once | Both drags are local until release; the first release writes `map.json`, the second release overwrites it — last release wins, and both browsers converge on it. Live events carry the `dragId`, so a stale glide from the superseded drag is ignored. No crash, no lost token. |

---

## 5. Map images

### 5.1 Upload path (production)

1. The DM taps **"Upload map image"** in the Maps view (DM toggle on) and picks a file.
2. The browser checks type and size **before** uploading (JPG, PNG or WebP; max 8 MB; max 4096 px on the long edge) and offers to shrink an oversized image in the browser first (canvas downscale, keeping the aspect ratio) — so a 12 MB phone photo becomes a 3 MB map instead of an error.
3. The file is POSTed to `api/map-image.js` (multipart form data). The server re-validates type, size and dimensions from the file headers, generates a random unguessable key (`maps/<random-id>.<ext>`), and stores it in the Blob store with **public** access.
4. The server returns the public URL and blob key. The client writes them into `map.json` (a normal map mutation, synced like any other) and the map image loads for every browser.
5. **Replacing** a map deletes the old image blob first (the server deletes `blobKey` from the old `map.image` when a new one is stored). **Deleting** a map removes both the `map.json` image reference and the blob. Old images never accumulate silently.

### 5.2 Where images live, and what the quota means

- **Production:** the same Blob store as the party — `dnd-party` (`store_dc9nYODTR1NVnoKV`), which is already connected to the production project. Map images are public blobs; `map.json` stays private.
- **Hobby quota (Vercel Blob, verified 28 Nov 2026):** 1 GB storage (monthly average), 10 GB data transfer a month, 10,000 simple operations and 2,000 advanced operations a month. Over the limit, Hobby does not bill — Blob access is blocked until 30 days have passed.
- **What that means in practice:**
  - A typical battlemap JPG is **1–5 MB** (a 2000×1500 photo-quality map is about 2–4 MB; a Foundry scene export is similar). 1 GB holds roughly **200–500 maps**. The group will use a handful per campaign. Storage is not a constraint.
  - Transfer: each browser loads the image once per map open, then the CDN caches it. 10 GB a month is about **2,500 loads of a 4 MB map** — six players will not approach it.
  - Operations: one advanced operation per upload; 2,000 a month is far beyond the group's uploads.
  - Current store usage is a few kilobytes of JSON (`party.json`, `combat.json`, `visits.json`), so maps start from effectively empty.
  - The real guard is the **8 MB per-image limit** (§5.3), which keeps any single upload small and keeps the store from filling with phone photos.
- **Public vs private:** map images are public URLs, but unguessable (a random 16-character key in the path). Anyone with the link can view the image; nobody can list the store's images. That matches how the map already works — anyone with the sheet link can see the party. If Paul would rather the images were private, the alternative is a proxy route (`api/map-image.js` streams the image after checking the request came from the sheet) — more code, same quota, and it would make every image load a function invocation. The design default is public-with-random-key; see open decisions (§11).

### 5.3 Limits

| Limit | Value | Why |
|---|---|---|
| Max file size | 8 MB (server rejects larger) | Keeps the 1 GB store and the 10 GB transfer allowance comfortable; a battlemap never needs more. |
| Formats | JPG, PNG, WebP only | Everything else is rejected server-side, not just in the file picker. |
| Max dimensions | 4096 px on the long edge | Beyond that, browsers and phones struggle to render it smoothly. |
| Recommended | ≤ 3000 px on the long edge, ≤ 5 MB | Loads fast on a phone over mobile data. |
| Maps per party | 1 active map (see below) | The group plays one encounter at a time. A map library (several saved maps) is a later feature, not this build — the `map.json` shape already has a `name` field, and a library would be a list of these shapes. |

### 5.4 Staging (no Blob store — by design)

The staging project has **no Blob store connected**, so `api/map.js` and `api/map-image.js` return 503 `blob_not_configured` there, exactly as `api/party.js` does today. The design handles staging testing three ways:

1. **Paste an image URL.** The Maps view on staging offers "Use an image URL instead" — paste any direct image link (a Foundry scene image hosted elsewhere, an image from the web, a previous Blob URL). The map stores the URL, no upload needed. This is how Paul tries the map on staging first.
2. **localStorage fallback for `map.json`.** Tokens, grid, ruler and calibration save to `dnd-map-v1` in that browser, exactly as the party and combat fall back locally on staging. Grid, snap, ownership and ruler can all be proven end to end in one browser.
3. **Fake cloud in the test harness.** The independent suite's two-browser tests run against an in-memory fake cloud (the same technique `tests/shared-combat-test.js` uses), so cross-browser sync is proven in the suite even though staging itself has no store.

**Honest limit:** true cross-browser sync (two real browsers sharing one map) cannot be proven on staging until either (a) a Blob store is connected to the staging project, or (b) the feature is promoted to production. Option (a) is a real possibility — a second store, `dnd-party-staging`, connected to the staging project only, costs nothing on Hobby and keeps staging data out of the live party. See open decisions (§11). Until then, staging proves everything except the live cross-browser hop, and the suite's fake-cloud tests cover that hop.

---

## 6. Grid calibration and ruler

### 6.1 Grid calibration

The grid is defined by three numbers in `map.json` (`map.grid`): `sizePx` (pixels per square at zoom 1), `offsetX` / `offsetY` (pixels from the image's top-left corner to the first grid intersection), plus `feetPerSquare` (5 by default).

**How the DM sets them (Maps view, DM toggle on):**
- **Drag to calibrate (primary):** the DM drags across a known run of squares on the image — e.g. drag from one grid intersection across 10 squares — and the sheet computes `sizePx = distance ÷ 10` and snaps the offset to the drag start. This is the fastest way to line a grid up on a map that already has one printed on it.
- **Nudge controls:** size in pixels (number field + slider), offset nudged with arrow buttons (1 px per tap, 10 px with Shift held). The grid overlay redraws live as you adjust, so you can see it line up.
- **Feet per square:** a small field, default 5. Only affects the ruler's feet readout, never positions.

**Why positions survive calibration:** tokens store their position in **grid squares**, not pixels. Changing `sizePx` or the offset moves the grid lines under the tokens; the tokens stay on the same squares. If a re-calibration leaves a token looking off-grid, it snaps to the nearest square centre the next time it is dragged. Changing `feetPerSquare` changes only the ruler readout.

### 6.2 Ruler

- **Use:** with the ruler tool on, tap/click two points on the map. A line is drawn between them and a label shows the distance in feet.
- **Maths:** distance in squares = straight-line pixel distance ÷ `sizePx`; feet = squares × `feetPerSquare`, rounded to the nearest 5 ft. Example: grid 40 px, two points 200 px apart = 5 squares = 25 ft. A 3–4–5 triangle (3 squares right, 4 up) reads 5 squares = 25 ft.
- **5e diagonals:** the ruler reports straight-line distance, which in 5e means each square costs 5 ft including diagonals (the default rule). The Dungeon Master's Guide optional rule (every other diagonal costs 10 ft) is not implemented — the ruler shows raw feet and the DM adjudicates. This is stated in the ruler's own hint text so nobody mistakes it for the variant rule.
- **Zoom/pan invariance:** the ruler converts screen points to image points first (subtract pan, divide by zoom), then to squares, then to feet. Zooming or panning never changes a measurement.
- **Sharing:** the live preview while dragging the ruler is local only. Releasing publishes the finished measurement into `map.json` (`ruler: { from, to, by, at }`) so every browser sees the same measurement. Closing the ruler tool clears it (`ruler: null`).
- **Calibration changes:** if the DM recalibrates the grid while a measurement is published, the measurement is re-derived from its stored square coordinates — it still reads correctly, because the endpoints are stored in squares, not pixels.

---

## 7. Future-proofing — what makes each deferred feature addable

Paul will want all of these eventually. For each one: what this design already provides, and what will still be hard.

### Combat integration (foes as tokens, turn highlighting, HP bars)

- **Ready:** tokens already link to characters by `charId` and carry a reserved `foeId`; the `combat` slot exists in `map.json` (`linked`, `encounterId`, `turnTokenId`, `showHpBars`); token `hp`/`ac` copies already exist so HP bars are a rendering change, not a data change; the realtime channel already carries typed events, so `turn-advanced` can travel on it; the DM/player render split already exists.
- **Still hard:** two sources of turn truth. `combat.json` owns the turn order today, and the map must mirror it, not duplicate it — the integration must decide a single-writer rule (`combat.json` is the authority; the map only renders `turnTokenId` from it) or the two will drift. Foe tokens are derived from `combat.json` foe entries, not stored in `map.json`, so a foe added mid-fight appears on the map without a map save. That derivation is the fiddliest part of the integration.

### Fog of war (DM reveals areas; players see only revealed parts)

- **Ready:** the `fog` slot exists (`enabled`, `revealed` areas in square coordinates); the render split (DM path / player path) exists from day one; the realtime channel has a reserved `fog-reveal` event; tokens already carry a reserved `visible` flag.
- **Still hard — the honest part:** real fog enforcement cannot be done by covering the image in the browser, because the player's browser has already downloaded the whole map image — a curious player could just look at the image URL. True enforcement needs the **server** to serve a masked version of the image (pixels outside revealed areas blacked out or cropped) so hidden parts never reach the player's browser. That means image processing in `api/map-image.js` (or pre-rendered masked variants per reveal), which is genuinely the biggest chunk of work after tokens. Client-side-only fog is cosmetic and must be labelled as such if it is ever shipped that way. The enforcement point is reserved in `api/map.js` (Diagram 4) — but building it is a separate, sizeable job.

### AoE templates (circles, cones, lines)

- **Ready:** the `templates` array exists with its shape defined; rendering is an overlay layer exactly like the ruler; the realtime channel has a reserved `template-added` event; grid-aware geometry (square coordinates) is already the map's native unit.
- **Still hard:** very little. This is the easiest future feature. The remaining work is geometry details (cone orientation and width, line thickness in squares) and a delete affordance. No state restructuring, no new transport, no enforcement problem.

### Pings ("look over here" markers)

- **Ready:** the `pings` array exists with its shape defined (including `expiresAt`); the realtime channel has a reserved `ping` event; rendering is a transient marker overlay.
- **Still hard:** very little. The remaining work is expiry (the server prunes pings older than ~10 seconds on read, or clients ignore expired ones) and spam control (one ping per browser per 2 seconds, enforced in the UI and capped by the server's sanitise rules). No state restructuring.

---

## 8. Testing plan

### 8.1 New independent-suite map cases

Extend `tests/independent/` (same rules as the existing 195 cases: no importing sheet code into test logic, UI-driven, seeded dice, assertions on rendered state). New cases:

| Case | What it proves |
|---|---|
| `map-grid-feet` | Grid 40 px, 10 squares = 400 px = 50 ft (feet per square 5). |
| `map-calibration-keeps-tokens` | Change `sizePx` 40 → 50; tokens stay on the same squares. |
| `map-token-snap` | Drag a token to a fractional square; on release it lands on the nearest whole square. |
| `map-token-snap-large` | A size-2 token snaps to whole squares and occupies 2×2. |
| `map-ruler-distance` | 3 squares right + 4 up reads 25 ft (3–4–5 triangle). |
| `map-ruler-zoom-invariant` | Same two points read the same feet at zoom 1 and zoom 2. |
| `map-ownership-own` | Browser A (owner) can drag its token. |
| `map-ownership-other` | Browser B (different visitor id, not DM) cannot drag A's token — the drag is refused and the token does not move. |
| `map-ownership-dm` | A browser with the DM toggle on can drag any token. |
| `map-ownership-takeover` | B takes over an unclaimed token by choosing that character; A then cannot drag it. |
| `map-roundtrip` | Map state (grid, tokens, ruler) round-trips through the fake cloud with `rev` incrementing. |
| `map-stale-no-overwrite` | A browser with a stale high-`rev` local map loads and does **not** overwrite the live shared map (the dirty-flag rule, same class as the 27 Nov combat bug). |
| `map-two-browser` | A moves a token; B sees the new position after a poll. |
| `map-image-too-big` | A 20 MB upload is rejected (client pre-check and server rule). |
| `map-image-bad-type` | A `.exe` / `.svg` upload is rejected. |
| `map-token-unlinked` | A token whose character was deleted from the party shows "unlinked" and is draggable only by the DM. |
| `map-live-event-is-hint` | A `token-move` event moves the rendered token but does not change `map.json` or `rev`. |

### 8.2 Multi-browser scenarios (harness + manual)

- **Two-browser harness (fake cloud, fake Ably transport):** A drags, B sees the token glide live; B tries to drag A's token and is refused; DM moves any token; stale browser with high `rev` loads and does not overwrite; network kill mid-drag (transport dropped, drag continues locally, release converges via poll); concurrent drags of the same token by owner and DM (last release wins, no crash); a browser that loads while offline, then comes online, does not resurrect a stale map.
- **Manual on staging (Paul):** open the staging link on laptop + phone; paste an image URL; calibrate the grid by dragging across 10 squares; claim a character on each browser; drag tokens; use the ruler; check the map on a phone-width screen (390 px — still unverified anywhere in the sheet, and the map is the most layout-sensitive view yet).

### 8.3 How the breaker agent's attacks map to design decisions

The breaker subagent will attack the staging build. Each attack class is answered by a design decision, not by hope:

| Breaker attack | Design answer |
|---|---|
| Multiple simultaneous browsers | `rev` + `updatedAt` ordering; last write wins; all browsers converge on the next poll. |
| Permission bypass attempts | Ownership is UI-enforced only — stated openly (§4.3). Server sanitises shape and bounds and records `movedBy`, but cannot verify identity. A bypass that moves a token in the attacker's own browser is expected; a bypass that corrupts shared state must fail at sanitisation. |
| Concurrent drags of the same token | `dragId` per drag; stale live events ignored; last release wins; live events are hints, `map.json` is truth. |
| Stale-browser overwrites | Dirty flag: a browser pushes only state it mutated in this session (§3.4). Same fix as the 27 Nov combat bug. |
| Network kill mid-drag | Local drag continues; release saves via poll path; other browsers converge within ~4 s (§3.3). |
| Extreme images | 8 MB / 4096 px server-side limits, client pre-check, downscale offer (§5.3). A 20 MB or 100-megapixel upload must be rejected, not stored. |
| Huge token counts / giant payloads | Max 50 tokens, 256 KB body cap in `api/map.js` (§2). |
| Rapid drag spam | Live events throttled to ~15/second per browser; map saves debounced 800 ms (§3.2, §3.4). |
| Reload / localStorage cleared mid-session | Identity re-claimable via "Take over"; token positions live in `map.json`, not in the browser (§4.4). |
| Corrupt / hand-crafted `map.json` POSTs | Server sanitise-to-known-fields, coordinate bounds, `size` 1–4, image URL must be a Blob URL or null (§2). A bad POST is a 400. |

---

## 9. Rollout

### 9.1 Staging-first sequence

1. **Build on staging only.** New modules + `api/map.js` + `api/map-image.js` + `api/realtime-token.js`, wired into the sheet. No production deploy, no writes to the production Blob store.
2. **Suite green locally, then on staging.** Existing 195 cases must still pass, plus the new map cases (§8.1). `diff-foundry.js` must still give 0 diffs.
3. **Two-browser proof on staging.** Harness proof (fake cloud + fake Ably transport) plus a manual check: Paul opens the staging link on two devices, pastes a map image URL, claims a character on each, drags tokens, uses the ruler.
4. **Breaker agent attacks staging.** Fixes land on staging; suite re-run after each fix.
5. **Paul tries it on staging and approves.** Nothing is promoted on a green suite alone — Paul's say-so is the gate.
6. **Promote the exact tested build to production** (byte-identical, same as every promotion so far). Verify production returns 200, all split files 200, suite passes against production.
7. **Switch on live dragging** (if the Ably key is ready — see §9.3). Until then production runs poll sync with the "Live dragging off" status line shown honestly.
8. **Verify on production with the six real characters.** Load the map, confirm the six tokens appear, confirm the live party and the live combat encounter are untouched.
9. **Update `STATUS.md`** with the deployment id, suite result, and what was verified.

### 9.2 What "done" looks like on staging

- The Maps button opens a Maps view from the roster and from inside a sheet.
- A map image loads (URL paste on staging; upload path proven in the harness and, if a staging store is connected, for real).
- Grid calibration by drag-across works and the overlay lines up with the image.
- The six party characters appear as tokens; claiming works; the owner can drag their token with grid snap; another browser cannot drag it; the DM can drag any token.
- The ruler reads correctly, including when zoomed.
- Live dragging glides on the second browser when the transport is configured; when it is not, the status line says so and moves still sync within ~4 seconds.
- The full suite passes on staging (195 existing + new map cases), `diff-foundry.js` 0 diffs, and the breaker agent's findings are fixed or explicitly accepted.
- Staging is left clean: the deployed staging build is the tested one, and `STATUS.md` says so.

### 9.3 What is needed before production

- **Paul approves this design** (the gate for starting the build).
- **Paul tries staging and approves the build** (the gate for promoting it).
- **Ably account + key** — only if live dragging is wanted on day one of production. Without it, production ships with poll sync and the honest "Live dragging off" line, and live dragging is switched on later by setting the key (no code change). See open decisions (§10).
- **Staging Blob store decision** (§10, decision 2) — only affects how thoroughly staging can be proven, not production.
- **Nothing else.** No new Vercel plan, no payment, no change to the party, combat, or visitor features.

---

## 11. Bug-fix round — 28 Nov 2026 (after the breaker + live proof)

Paul chose "fix them all and re-test on staging". The build as designed shipped with 13 bugs; all were fixed on staging only (deployment `dpl_BQ1rKbV4QA5NEE41wLG4sLoKvgoU`). The design decisions did not change — the fixes are corrections to the implementation of the design, recorded here so the doc stays true:

- **§6 grid: tokens render through `squaresToPx`.** The design's one conversion (pixels = squares × size + offset) is now the one the renderer uses too. Before, tokens rendered at `x * sizePx` with no offset, so after calibration a token sat a full square off its square and drops stored the wrong square.
- **§4.2 claiming: one character per browser (DM excepted).** Claiming a second character releases the first; "Play a different character" releases the old claim. The design said "first claim wins" and never said what switching does — switching now releases.
- **§4.4 edge cases: per-token delete.** The design gave the DM only whole-map Delete. There is now a per-token delete (DM, or the token's owner via Refresh) with `deletedTokens` remembered in `map.json` so sync does not recreate a deleted token; "Refresh tokens from party" is the undo.
- **§2 state shape: `movedBy` is implemented.** Every drag release records `{visitorId, at}` on the token; the DM claims panel shows "last moved by you / another browser".
- **§2 state shape: reserved slots are strictly validated, not carried through.** `fog.revealed`, `templates` and `pings` must already match the shapes in §2 — anything else is dropped server-side and client-side, so a bad client cannot smuggle arbitrary JSON into the shared file through them.
- **§3.4 poll sync: a drag survives a re-render.** Drag/pan/calibration state lives outside the re-rendered DOM, pointer handlers are bound on `window` as well as on the token, and poll renders / remote-state applies defer until the interaction ends (remote state is stashed and applied on release, with the dragged token's position on top). This was the root cause of the live proof's "browser B cannot drag its own token": a poll re-render landing mid-drag destroyed the token element and silently killed the drag.
- **§5 images: a pasted URL is probed before the party is told it is set.** The design assumed a pasted URL loads. It may be a 404 (the live proof's tiger link was), so the URL is now loaded with `new Image()` first — un-loadable links get a clear error, never a success toast — and a rendered image that fails to display toasts once per URL instead of showing a silent broken-image icon.
- **§5 images: the image `load` handler re-renders only when the world size changed.** Unconditionally re-rendering on load looped forever (new img → cached load → render again), detaching the token and inputs under the pointer whenever a working image loaded. Found by the re-test proof, not by the breaker.
- **Pan is clamped; token placement is clamped to the map's real bounds; oversized POSTs answer 413, never 500.** See STATUS.md for the full per-bug list, the suite result (224/225, 1 recorded gap) and the 20/20 real-browser two-browser proof.

## 10. Open decisions for Paul

1. **Ably account — now or later?** Create a free Ably account (no card) and hand over the API key via secure entry so live dragging works from day one — or ship production with poll sync first ("moves sync within a few seconds") and add the key later? The key is the only thing standing between the build and true live dragging.
2. **Staging Blob store?** Create a second Blob store (`dnd-party-staging`) connected to the staging project only, so staging can prove real cross-browser map sync with real image uploads? Costs nothing on Hobby and keeps staging data out of the live party. Or keep staging store-less and test with pasted image URLs + the fake cloud in the suite?
3. **Map images as public unlisted URLs — acceptable?** Anyone with the link can view the image; nobody can list the store. The alternative (private images behind a proxy route) is more code and burns a function invocation per image load. The default is public-with-random-key.
4. **DM as a local toggle — acceptable?** "I am the DM" is a switch on your own browser, not a role the server enforces. There are no logins, so nothing stronger exists without accounts. Is that the right trade-off for the group?
5. **Ruler: shared measurement or local only?** The design publishes the finished measurement to `map.json` so everyone sees it. Would you rather the ruler was purely local (only you see your own measurement)?

---

## Appendix — file inventory for the build

**New:** `js/map.js`, `js/map-render.js`, `js/map-sync.js`, `js/realtime.js`, `api/map.js`, `api/map-image.js`, `api/realtime-token.js`, `tests/map-test.js` (harness-level map tests) plus new cases in `tests/independent/cases.js`.

**Changed:** `index.html` (Maps button, `viewMap`, script tags), `js/bindings.js` (button wiring), `js/storage.js` (3 new keys), `css/style.css` (map styles).

**Untouched:** `js/cloud.js` (party/combat sync), `js/combat.js`, `js/dice.js`, `js/characters.js`, `js/foundry.js`, `js/reference.js`, `api/party.js`, `api/combat.js`, `api/visits.js`, `data/srd.js`, `lib/blob-store.js` (reused, not changed).

**Not built in this round (reserved in the design, see §7):** combat integration, fog of war, AoE templates, pings, a map library (multiple saved maps).
