# Project Status

Last updated: 2026-12-17

## What this is

Tooling and UIs for managing a Philips Hue Bridge (BSB002 v2 round,
192.168.1.251). The bridge's rule table filled to ~186/200 after several apps
created scenes, rules and animated effects, which broke Hue Essentials. This
repo exists to audit, clean up and directly manage every bridge resource.

Two user-facing systems share the job:

- **Web app** (`hue_web/`) - FastAPI backend + vanilla JS frontend, run from a
  desktop on the LAN.
- **Android app** (`android/`) - standalone Kotlin/Compose port of the web UI,
  talks to the bridge with no server in the middle.

Plus one-shot **CLI scripts** (`scripts/`) for dumping, auditing and bulk
cleanup. They are the oldest layer; the web app subsumes most of their daily
use.

## Repo layout

| Path | Role |
|---|---|
| `hue_web/server.py` | FastAPI proxy + snapshot/state/event endpoints, port 8088 |
| `hue_web/static/` | `index.html`, `app.js` (~4.8k lines, single-file frontend), `style.css` |
| `android/` | Gradle project, `app.hueconfig`, minSdk 26 |
| `scripts/` | `hue_dump`, `hue_audit`, `hue_cleanup`, `hue_create/register_entertainment` |
| `bridge_token.json` | Bridge IP, v1 token, v2 `hue-application-key`, clientkey, HA creds (gitignored) |
| `hue_state.json` | Server-persisted UI state for the web app (gitignored) |
| `dumps/` | Full bridge snapshots from `hue_dump` (gitignored) |
| `hue-server.log` | Uvicorn log (gitignored) |

## How the web app works

`server.py` proxies to the bridge and serves the frontend:

- `ANY /api/v1/{path}` → bridge CLIP v1 over HTTP (token in URL path)
- `ANY /api/v2/{path}` → bridge CLIP v2 over HTTPS (`hue-application-key` header)
- `GET /api/state?scene_details=0` → full v1 snapshot in one call (scenes arrive without
  lightstates; `GET /api/scene_lightstates` fetches them progressively,
  8-way concurrent, first 200 scenes)
- `GET /api/events` → SSE relay of the v2 eventstream
- `GET,PUT /api/localstate` → persisted UI state (orderings, sequences,
  button configs, scene room defaults and panel prefs) shared across browsers
- `POST /api/ha/service/{d}/{s}` → Home Assistant service calls
  (entertainment control)

`app.js` holds the full snapshot in memory, caches it in localStorage (30s
TTL), renders optimistically after each mutation, and subscribes to
`/api/events` for live light state. Navigation is 5 sections / 9 tabs:

- **Overview** - room selector, lights, scenes and sequences beside an
  independently scrolling remote panel on desktop
- **Devices** - Remotes (button config panes, rule summaries), Sensors
- **Automation** - Rules (list/create/edit/toggle/delete), Schedules,
  Resourcelinks
- **Entertainment** - start/stop streaming, create/delete areas, save
  positions
- **Maintenance** - Whitelist, Cleanup (orphan scenes/rules/sensors,
  per-owner rule deletion)

The web UI supports drag-and-drop reordering of lights, scenes and remote
tabs, scene drops onto lights/rooms/buttons, undo for supported deletes,
scene capture and per-light editing.

## Scene cards and room defaults

Both clients show **one card per scene family**. Builtins such as Relax
group by name. For custom scenes, a copy stores the original scene ID in
`appdata.data` with `appdata.version = 73`. Unrelated custom scenes with
the same name stay separate.

1. By default, a card follows the main room selector. Its room labels
   list the variants already on the bridge.
2. On a multi-room card, select a room name to make it the default for
   just that card. This changes the preview without recalling a scene,
   changing the main room or affecting any other card.
3. Click the card to recall that variant. Web **Edit** and **Cycle** also
   target the chosen variant. **Auto** restores the main room selector.
   An explicit drop onto a room overrides the default for that use only.

The web stores defaults by family in `hue_scene_rooms` and syncs them via
`/api/localstate`. Android stores its own defaults per bridge IP in
SharedPreferences. If the chosen room or variant disappears, the card
falls back to the main selector. The bridge stores scenes, not UI defaults.

When a room lacks a variant, the first recall or remote assignment **Save**
creates a GroupScene for that room. Shared lights retain their settings;
the source pattern repeats across the remaining lights. The clients check
for an existing variant before creating another. Each copy uses one bridge
scene slot and can be edited independently. Local palettes and browser
sequences are not themselves bridge scenes.

## Remote assignments

- **Press (release)** fires after a short press. **Hold** is separate.
  **Advanced events** includes press down, hold repeat and release after
  hold, and opens by default for assigned events. Available triggers
  depend on the switch. Press down can also fire before a hold.
- **Single** recalls one scene. **Cycle** keeps the initial scene and
  advances one step per event, wrapping to step one. A bridge counter
  remembers the position; this is not timed double-tap detection.
  **Toggle** alternates room power.
- On the web, drop a scene to replace a single action, or choose Cycle
  and insert or append steps. Review the target room and **Save** to
  write rules. **Reset** discards the draft. Android uses pickers instead.
- To move an entire assignment on the web, drag its grip to an empty
  event on the same remote and confirm **Save move**. The web editor
  rechecks the rules and changes their event conditions in place, preserving
  actions and counter state. It attempts to undo earlier changes if a
  later rule update fails. Refresh Android to see the moved assignment.

## How the Android app works

No backend. `HueClient` reimplements what `server.py` does client-side:
v1 over HTTP, v2 over HTTPS with a scoped trust-all manager for the
bridge's self-signed cert, and a raw SSE reader for
`/eventstream/clip/v2`. Credentials live in a setup screen backed by
SharedPreferences.

Three screens: **Setup**, **Rooms** (the Overview equivalent), **Remotes**.
Room, light and scene grids use at most two columns. Remote editors use
the full width.
`HueViewModel` keeps a single `UiState` flow: loads `SnapshotCache` for
instant paint, refreshes the full snapshot, then fetches scene lightstates
progressively and applies eventstream deltas to light state.

## Relationship between the two

The Android app ports the daily controls from the web app. Both clients
use the same bridge resources but run independently:

- **Palettes** - all 12 `_pal_*` scenes identical (ids, names, xy values)
- **Scenes** - shared family markers and room-specific bridge variants.
  The web recalls GroupScenes through group actions; Android applies
  stored lightstates directly.
- **Button configs** - same `btn_cfg_<sid>_<btn>[_ev<code>]` key scheme,
  same three modes (toggle / scene / cycle), same `CLIPGenericStatus`
  counter-sensor mechanism, same `bridgeGeneratedName` 32-byte naming,
  same `bridgePostId` response parsing
- **Rule derivation** - `deriveButtonConfig` rebuilds configs from live
  bridge rules on both sides, so a setup made in one UI is readable and
  manageable in the other
- **Reconcile** - both clients drop stale config references when rules
  disappear or move to a different event

What differs by design:

- **Persistence** - Android does not read web orderings, preferences or
  `btn_cfg` entries. Both clients can derive supported assignments from
  the same bridge rules.
- **Deletion UX** - web uses undo-toast windows; Android uses in-place
  confirm buttons.
- **Interaction model** - web assigns scenes to buttons by drag-and-drop;
  Android uses explicit pickers.
- **HA credentials** - the Android setup screen collects `haUrl`/`haToken`
  but nothing calls them yet.

## Feature parity

| Web feature | Android status |
|---|---|
| Rooms overview: selector, group on/off + bri, light cards, scene grid | Ported |
| Palette scenes | Ported (identical data) |
| Room labels, per-scene defaults and automatic room copies | Ported |
| Move assignments between button events by dragging | Web only |
| Remotes: inputs, events, rule summaries, last-used, battery | Ported |
| Button configs: toggle/scene/cycle + counter sensor | Ported |
| deriveButtonConfig / reconcile | Ported |
| Rule delete (per-remote) | Ported |
| Sequences (shelf, editor, apply) | Not ported |
| HE anim groups from resourcelinks | Not ported (he-effect scenes filtered out of grid) |
| Scene capture / delete / lightstate editing | Not ported |
| Group create/delete/rename | Not ported |
| Drag-and-drop ordering everywhere | Not ported |
| Sensors tab | Not ported |
| Rules tab (global list, create/edit/toggle) | Not ported |
| Schedules tab | Not ported |
| Resourcelinks tab | Not ported |
| Whitelist tab | Not ported |
| Entertainment tab (stream control, areas) | Not ported |
| Cleanup tab (orphans, per-owner delete) | Not ported |
| Undo deletes | Not ported (confirm instead) |
| Server-synced UI prefs | Not ported (device-local prefs) |

Android `BridgeSnapshot` parses `schedules`, `resourcelinks` and `config`,
but the automation, entertainment and maintenance screens remain web-only.

## Conventions worth knowing

- Single-file frontend on purpose; no build step, no framework.
- Light controls use optimistic updates. Remote assignments use drafts;
  resolve any required scene copies before replacing the old rules.
- v1 name limit is 32 bytes; generated rule/sensor names go through
  `bridgeGeneratedName` on both platforms.
- Mutating v1 requests deduplicate in-flight on the web side so
  double-clicks collapse into one call.
