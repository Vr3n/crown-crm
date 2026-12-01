# Data-flow debugger

Status: implemented
Read with: `27-logging-and-debugging.md`, `backend-implementation-guidelines.md`

## 1. The problem

A click on Accounts fires a TanStack query, which calls `api.accounts.groups()`,
which invokes one Tauri command, which dispatches to `masters`, which runs three
SQL statements. When the screen shows the wrong tree there is no way to see
which of those five steps produced the data. The JSONL log in
`27-logging-and-debugging.md` records that a call happened and how long it took;
it deliberately does not record arguments or results, so it cannot answer "what
came back, and what did the database actually return".

This adds a second, separate capture: **spans with raw payloads**, viewable live
in the app and readable by an agent.

## 2. The model

One record shape, written by both sides and read by everything:

```ts
interface SpanRecord {
  id: string            // node id, unique across both sides
  traceId: string       // the operation; one renderer call
  parentId: string | null
  side: 'renderer' | 'backend'
  kind: 'rpc' | 'sql'
  name: string          // channel, or the statement for SQL
  startedAt: number     // epoch ms, so both sides share one axis
  durationMs: number
  status: 'ok' | 'error'
  input?: unknown       // raw, unredacted
  output?: unknown      // raw, unredacted
  error?: { code?: string; message: string } | null
  stack?: string[]      // JS frames on renderer spans
  route?: string        // hash route the call was made from
}
```

A **trace** is every span with the same `traceId`. A **group** is the burst of
traces that share a screen and ran back to back, which is the unit a person
actually navigates. The **tree** comes from `parentId`. Nothing else is stored:
the sidebar, the waterfall, the call tree, the graph and the inspector are all
projections of the same span set. Adding a capture point means emitting spans,
not extending the view.

The tree for one request looks like this:

```
ui rpc       12.4ms  accounts:groups
   input  {"args":[{}]}
   output [{"id":1,"name":"Assets"}]
   └─ rust rpc       11.1ms  accounts:groups
         input  {"args":[]}
         └─ rust sql        400µs  SELECT id, name FROM account_groups WHERE company_id = 1
```

The renderer passes its span id to `rpc` as `parentSpanId`, so the backend
command nests under the call that caused it instead of appearing as a second
root. SQL nests under the command through a thread-local frame stack.

## 3. Capture points

Three, each a single line at a boundary that already existed.

| Where | File | What it adds |
|---|---|---|
| RPC bridge | `src/renderer/src/api/index.ts` | The renderer span: channel, exact `args`, unwrapped result or `{ code, message }`, duration, JS stack. |
| Tauri command | `src-tauri/src/lib.rs` (`rpc`) | The backend span: channel, args, result, duration. |
| SQLite profile hook | `src-tauri/src/db/mod.rs` → `debug::trace_connection` | One span per statement, with `sqlite3_expanded_sql` so parameters are real values. |

The SQL hook is registered once on the connection. Repositories did not change:
`rusqlite` calls the profile callback for every prepared statement, and the
debug module parents it to whatever frame is open on the current thread. Outside
an open span nothing is recorded, which keeps startup migrations out of the file.

Two more feeds are captured in the renderer without touching feature code:

- `debug:span` — backend spans arrive as a Tauri event and join the live buffer.
- TanStack Query `queryCache` / `mutationCache` subscriptions — every fetch,
  mutation, invalidation and cache write, with its key and payload.

## 4. Its own window

The debugger is a **separate native window**, not a route. You keep it beside
the app while you reproduce something; it never replaces the screen you are
trying to observe.

- The window is created **hidden during setup**, before the event loop starts, and
  `Ctrl+Shift+D` / the bug icon only shows and focuses it. This matters: a webview
  created from a command *after* the loop is running is built successfully but
  never navigates, which reads as a blank white window. Creating it at setup is
  the path Tauri documents for extra windows, and it makes opening instant.
- Closing the window hides it (`CloseRequested` → `prevent_close` + `hide`), so
  it can be reopened for the life of the process. It costs one idle webview in
  a debug build; that is the trade for instant, reliable opening.
- It loads `debug.html`, a second HTML entry that mounts only the debugger: no
  router, no session, no query client. It therefore cannot render the product,
  and cannot make an RPC that pollutes the traces it is showing.
- The window is labelled `debug` and listed in
  `src-tauri/capabilities/default.json`, which is what gives it permission to
  invoke commands and receive events.
- `debug.html` installs a small error trap. If the window ever comes up blank it
  prints the exception, or "module did not mount", instead of leaving an empty
  rectangle — a debugger that fails silently is useless.

### How the two windows share data

They don't share memory — a second webview is a second JS context. The backend
is the meeting point:

```
app window                     backend                     debugger window
----------                     -------                     ---------------
capture.ts  ── debug_record ──> ring + file ── debug:span ──> store
            ── debug_cache  ──> ring ────────  debug:cache ──> store
                                │
rpc / sql spans ───────────────>┘
                                ▲
              debug_recent ─────┘  (backfill on open)
```

`debug_record` re-emits renderer spans as `debug:span`; before, only backend
spans were emitted. `debug_recent` returns the ring so a window opened mid-run
is not blank. The window subscribes *before* it backfills, so nothing that
happens during the handshake is lost, and the store de-duplicates by span id.

## 5. Not in production

Four independent gates, each verified:

1. **Debugger entry** — `debug.html` is not a Vite build input, so `npm run
   build:web` emits only `index.html`. There is no page to load in a release.
2. **Window opener** — `open_debug_window`, `debug_record`, `debug_cache`,
   `debug_recent` and `create_debug_window` are all `#[cfg(debug_assertions)]`,
   and the commands are only registered in the debug command table. A release
   binary creates no second window and has no route to the trace store.
3. **App-side trigger** — the shortcut and the top-bar button are behind
   `import.meta.env.DEV`; the opener module is a dynamic import inside that
   branch, so it is dropped from the bundle.
4. **Backend capture** — `debug/mod.rs` selects `live` or `off` by
   `cfg(debug_assertions)`. `off` has the same signatures with empty bodies, so
   call sites need no `#[cfg]`.

Grepping `dist/assets/*.js` for `Data flow`, `debug:span`, `debug_recent`,
`open_debug_window` or `installDebugCapture` returns nothing, and `dist/` has no
`debug.html`.

The only always-compiled renderer piece is `debug/hooks.ts`, a ~30-line seam
whose `beginCall` returns `null` when no sink is installed — which is every
release build, before any payload is copied or measured.

A release build therefore writes nothing, emits nothing, and has no debugger
window. `npm run debug -- doctor` prints an empty folder and says why.

## 6. The view

`Ctrl+Shift+D`, or the bug icon in the top bar. `Close` in the window's top-left
hides it; the app keeps running.

### Groups, not a wall of calls

A screen is never one call. Opening Dashboard fires the summary, the company
profile, the licence check and three list queries inside 200ms. Six rows you have
to read to recognise is not navigation.

A **group** is a burst of calls that belong together. It starts when the screen
changes or when the gap since the previous call is long enough that it was a
separate action (`GROUP_GAP_MS`, 1200ms). The screen comes from the hash route,
read in `capture.ts` at call time and carried on the span as `route`; no React
plumbing, no navigation event to wire up, and it is correct even for a call fired
from a timer.

Every group gets a colour from a fixed eight-colour ring in `palette.ts`. The
ring alternates hue families and moves lightness with them, because rotating hue
at one lightness produces two blues that read as the same colour three groups
apart. A group's colour marks its rail, its label and every trace row under it,
so a burst stays visually one thing while you read it.

### Layout

```
┌──────────┬───────────────────┬───────────────────────────┐
│ Groups   │  Data path        │  Calls                    │
│          │  (resizable)      │  (waterfall + span tree)  │
│ group    │                   │                           │
│  trace   │                   │                           │
│  trace   │                   │                           │
├──────────┴───────────────────┴───────────────────────────┤
│ Inspector (full width, resizable)                        │
└──────────────────────────────────────────────────────────┘
```

- **Groups** (left) — group headers with colour, time, call and statement counts,
  and the traces underneath. Clicking the header selects the group's newest call;
  the chevron collapses it. The filter matches screen, channel and error text.
- **Data path** (middle) — the selected trace as a vertical tree: the call on top,
  the Rust command under it, statements under that. A node keeps its first six
  children and folds the rest into one `+N more` box, because a command with
  thirteen statements would otherwise be two thousand pixels wide. The Calls pane
  still lists every span.
- **Calls** (right) — the waterfall strip and the span tree. `↑`/`↓` move,
  `←`/`→` collapse and expand. Clicking a waterfall bar or a graph node selects
  that span.
- **Inspector** (second row, full width) — `Input`, `Output`, `Stack`, `SQL`.
  It sits underneath rather than in a third column because payloads and
  statements are what you actually read, and a narrow column truncated them.

All three dividers drag, and arrow keys move a focused divider. The inspector's
divider is inverted: it resizes the pane *below* it, so pulling up makes the
inspector taller. Sizes persist in `localStorage`, because a debugger you have to
re-arrange every launch is a debugger you stop opening.

A duration filter in the header (`All`, `100ms+`, `250ms+`) hides fast work from
the sidebar, the tree, the graph and the waterfall. Its thresholds are the heat
scale's own boundaries, so the filter and the colours never disagree about what
counts as slow. It is deliberately not persisted: a filter that survives a reload
is a filter that hides a bug next session. The inspector still lists every
statement of the selected trace, because "what did this call run" and "what was
slow" are different questions.

Segmented controls (Calls/Cache, the inspector tabs, Table/Raw) use a filled
accent for the selected state. Two shades of near-white next to each other is
how the first version ended up with a tab you could not tell was active.

### Colour

Colour is a role, not a mood. Four roles, never mixed:

| Role | Meaning | Where |
|---|---|---|
| group | which burst of work | rail, label, trace-row border |
| kind | which side produced a span | node rail, badge, waterfall bar, duration bar |
| status | ok or failed | dot, error text, failed count |
| heat | how much time it took | every duration number |

UI is the primary blue, Rust is the chart teal, SQL is the warm stamp tone. Before
this pass UI and Rust were both hue 235 at different chroma, which is why the
window read as one grey surface: two roles that must be told apart at a glance
were the same colour.

Heat uses the app's own distribution rather than a generic web budget. SQL here
runs under 2ms, a database-backed RPC lands around 50-100ms, and past a quarter
second is the kind of call worth opening:

| Band | Colour |
|---|---|
| under 16ms | success |
| under 100ms | muted |
| under 250ms | warning |
| 250ms and over | destructive |

The middle band is deliberately quiet, so only outliers draw the eye.

### Payloads

Every payload opens as a key/value table, with raw JSON one click away. Raw JSON
is correct and slow to read: the key sits on one line and its value two lines
down, and one nested object pushes everything else out of view. Flattening to
`path = value` rows keeps the shape (dotted paths preserve nesting) while putting
every leaf on one line, which is what you actually compare. `lines[2].amount` is
addressable without expanding anything. Rows are capped at 250 and the header says
how many were hidden.

`highlight.ts` tokenizes JSON and SQL in one pass. A highlighting dependency
would be larger than the rest of the feature and both grammars only need colour,
not a parse tree. Tones are theme tokens (`--primary`, `--success`, `--stamp`,
`--warning`, `--info`), already tuned for contrast on the cream and the dark
surface, so highlighting follows the theme without a second palette. Payloads
over 40k characters fall back to plain text rather than render ten thousand
spans.

### SQL lint

`sql-lint.ts` runs four rules, each one a mistake that is cheap to make in a
repository and expensive to notice:

| Rule | Severity | Catches |
|---|---|---|
| `select-star` | warn | reading every column |
| `write-without-where` | error | an `UPDATE`/`DELETE` that touches every row |
| `leading-wildcard` | warn | `LIKE '%…'`, which cannot use an index |
| `not-in-subquery` | warn | `NOT IN (SELECT …)`, which scans and breaks on NULL |

Literals and comments are stripped before the structural rules run, so a `where`
inside a string does not satisfy the write rule and a commented-out `select *`
does not fire. Anything broader fires on the app's legitimate queries and trains
people to ignore the marks.

Issues appear under the statement in the SQL tab, as a count on the statement row,
and as a marker on the SQL span in the Calls tree.

The **Cache** tab is the renderer data layer: every TanStack cache event with its
key, action, status and payload. It is the React-Query-DevTools view, and it is
where a stale-data bug usually shows up before any RPC is made.

The page reads from an external store (`debug/store.ts`) with a bounded buffer of
4000 spans and 600 cache events, so a long session cannot grow without limit.
The file is the durable record; the buffer is only what the window can show.
`Pause` stops recording without losing what is already on screen.

## 7. For agents

### MCP server

`scripts/debug-mcp.mjs` is a dependency-free stdio MCP server (JSON-RPC 2.0) over
the same trace files. Register it with a client:

```json
{
  "mcpServers": {
    "crown-debug": {
      "command": "node",
      "args": ["scripts/debug-mcp.mjs"],
      "cwd": "<repo>/crm"
    }
  }
}
```

| Tool | Answers |
|---|---|
| `debug_traces` | What ran recently. Filter by window, channel or failure. |
| `debug_trace` | The full call tree with raw input and output for every span. |
| `debug_span` | One span, raw. |
| `debug_sql` | The statements a trace ran, with expanded parameters. |
| `debug_search` | Which traces contain a string. |
| `debug_errors` | What failed in the last day. |
| `debug_doctor` | Where traces come from and whether any exist. |

Every tool is read-only. The server never writes to the app's data directory.

### CLI

```bash
npm run debug                         # recent traces
npm run debug -- trace <traceId>      # call tree with payloads
npm run debug -- span <spanId>        # one span, raw
npm run debug -- sql <traceId>        # statements and timings
npm run debug -- search "account_groups"
npm run debug -- errors
npm run debug -- doctor
```

Options: `--dir`, `--dev`, `--release`, `--since 10m`, `--channel`,
`--kind rpc|sql`, `--limit`, `--json`, `--payloads`.

## 8. Files

| File | Role |
|---|---|
| `src-tauri/src/debug/mod.rs` | Chooses `live` or `off` by build profile. |
| `src-tauri/src/debug/live.rs` | Span stack, ring buffer, JSONL writer, event emitter, SQL hook. |
| `src-tauri/src/debug/off.rs` | No-op surface for release builds. |
| `src/renderer/debug.html` | Entry for the debugger window. Not a build input. |
| `src/renderer/src/debug/debug-main.tsx` | Mounts the debugger alone. |
| `src/renderer/src/debug/hooks.ts` | Always-compiled seam the RPC bridge calls. |
| `src/renderer/src/debug/capture.ts` | App-window producer: spans, stacks, cache events, batching. |
| `src/renderer/src/debug/subscribe.ts` | Debugger-window consumer: events plus backfill. |
| `src/renderer/src/debug/open.ts` | Opens or focuses the window. |
| `src/renderer/src/debug/model.ts` | Types and the trace, group, tree and waterfall projections. |
| `src/renderer/src/debug/palette.ts` | The three colour roles: group ring, kind, status. |
| `src/renderer/src/debug/highlight.ts` | JSON and SQL tokenizers. |
| `src/renderer/src/debug/sql-lint.ts` | Four conservative SQL checks. |
| `src/renderer/src/debug/payload.ts` | Flattens a payload into key/value rows. |
| `src/renderer/src/debug/CodeBlock.tsx` | Token rendering for raw payloads. |
| `src/renderer/src/debug/PayloadView.tsx` | Table and raw views for one payload. |
| `src/renderer/src/debug/TraceGraph.tsx` | Vertical data-path tree. |
| `src/renderer/src/debug/splitter.tsx` | Draggable, keyboard-movable pane divider. |
| `src/renderer/src/debug/use-stored-size.ts` | Pane size that survives a reload. |
| `src/renderer/src/debug/store.ts` | Bounded live buffer, de-duplicated, `useSyncExternalStore`. |
| `src/renderer/src/debug/DebugPage.tsx` | The view. |
| `scripts/lib/debug-core.mjs` | Pure parser and projections shared by the CLI and MCP. |
| `scripts/debug.mjs` | Terminal reader. |
| `scripts/debug-mcp.mjs` | MCP stdio server. |

Trace files: `<data dir>\logs\debug-YYYY-MM-DD.jsonl`, three days retained. A
debug build uses `%APPDATA%\Crown Books Dev`, an installed release
`%APPDATA%\Crown Books`, so the two never mix.

## 9. Tests

- `src-tauri/src/debug/live.rs` — a statement inside a span is written as its
  child, with expanded parameters; a statement outside a span is not written.
- `tests/renderer/debug-page.test.tsx` — the model groups and nests spans, and
  the rendered page lists a trace, opens its tree, shows raw input, drills into a
  statement, shows a JS stack, filters and pauses.
- `tests/shared/debug-core.test.ts` — the CLI parser and projections, including a
  span whose parent is missing (kept as a root, never dropped).

## 10. Limits and follow-ups

- **`tauri dev` only.** The window loads `debug.html` from the Vite server. A
  packaged debug build (`tauri build --debug`) has no `debug.html` in `dist`, so
  the window opens blank and the error trap says why. That is acceptable: the
  debugger is a development tool, and release builds do not create the window at
  all.
- **The debugger window is created at startup, hidden.** It costs one idle
  webview per debug run. In exchange, opening is instant and reliable, and the
  page has already backfilled the trace ring by the time you look at it.

- **Renderer nesting is one level.** A call's parent is the trace, not the
  component that fired it. The JS stack covers the "who called this" question,
  so the tree stays honest instead of inventing a hierarchy.
- **No Rust backtraces.** Capturing one per command costs more than the work
  being measured and would distort every duration. The module dispatch chain is
  visible from the channel name.
- **Payloads are not redacted.** That is the point — it is a debugger — but it
  means the trace file can contain real business data. It lives in the dev data
  directory, is not shipped, and is pruned after three days. Never point a
  release build at a directory that holds traces from another person's data.
- **No rewind.** The view is a log of what happened, not a time-travel debugger;
  there is no state restore.
- **Cache events are in memory only.** They are high volume and derivable, so
  they are not written to the file. If an agent needs them, add a filtered writer
  rather than recording every event.
