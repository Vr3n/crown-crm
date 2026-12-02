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
  kind: 'rpc' | 'sql' | 'query'   // query is renderer work around a queryFn
  name: string          // channel, the statement for SQL, or the query key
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

- The window is created **on the first open**, by the `open_debug_window`
  command, which builds it and then shows it. A debug run that never opens the
  debugger owns no webview at all.
- Creating it after the event loop has started **does navigate** in this build.
  The old startup window existed because an earlier run saw a lazily created
  webview that never loaded; that did not reproduce. The measured open logs
  `window.create` at `16:36:59.829`, `window.load phase=started` at
  `16:37:00.124` and `phase=finished` at `16:37:00.657`, and the page had
  rendered its backfilled traces well inside the second.
- Closing it **destroys** it: `CloseRequested` is not intercepted. The next open
  builds a fresh window, which mounts, subscribes and then backfills from
  `debug_recent`, so it shows the ring as it stands at that moment.
- It loads `debug.html`, a second HTML entry that mounts only the debugger: no
  router, no session, no query client. It therefore cannot render the product,
  and cannot make an RPC that pollutes the traces it is showing.
- The window is labelled `debug` and listed in
  `src-tauri/capabilities/default.json`, which is what gives it permission to
  invoke commands and receive events.
- `debug.html` installs a small error trap. If the window ever comes up blank it
  prints the exception, or "module did not mount", instead of leaving an empty
  rectangle — a debugger that fails silently is useless.

### How the window was measured

The window is created after the event loop starts, so the evidence had to come
from outside the app. The app was built with `cargo build` and started directly
(not through `tauri dev`, whose file watcher restarts it whenever a source file
changes), with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port`
and a scratch `CROWN_BOOKS_USER_DATA`. The opener was then invoked from the main
window over the DevTools protocol:

```js
await window.__TAURI_INTERNALS__.invoke('open_debug_window')
```

Three things were read after each open: the `module:"debug"` lines in
`<data dir>\logs\app-*.jsonl`, the page targets in `/json/list` (a second target
at `debug.html` means a second webview exists), and `document.body.innerText` in
that target, which is what proves the page rendered rather than merely loaded.

Closing used `WM_CLOSE`, the same message the title-bar X sends. Afterwards the
window was gone from the OS window list, its page target was gone, and the app
window was still there and still answering, which is what "destroys rather than
hides" means.

The two fallbacks the issue listed were not needed. `about:blank` followed by
`webview.navigate`, and a dev-only `tauri dev --config` overlay, both exist to
work around a window that never loads. This one loads.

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

1. **Debugger entry** - `debug.html` is a Vite build input only when
   `CROWN_DEBUGGER=1`, so the default and every release build emit only
   `index.html`. There is no page to load in a release.
2. **Window opener** — `open_debug_window`, `debug_export_trace`, `debug_record`,
   `debug_cache` and `debug_recent` are all `#[cfg(debug_assertions)]`, and the
   commands are only registered in the debug command table. A release binary
   creates no second window and has no route to the trace store.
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

The CPU profiler follows the same gate: `debug/cpu.rs` is declared under
`cfg(debug_assertions)`, so a release binary has no recorder, no protocol call
and no `debug_cpu_*` commands.

## 6. The view

`Ctrl+Shift+D`, or the bug icon in the top bar. Closing the window destroys it;
the app keeps running, and the next open backfills what it recorded meanwhile.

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
where a stale-data bug usually shows up before any RPC is made. It has its own
filter and the same duration heat as the Calls tab, timed from the fetch or
pending action to the settle.

Pin a trace to compare two runs of the same screen. The diff pairs spans by depth
and name, not by id, shows both durations and the delta in milliseconds and in
percent, and labels a span that exists on only one side instead of counting it as
a change. Payload differences are shown as the leaves that changed.

The page reads from an external store (`debug/store.ts`) with a bounded buffer of
4000 spans and 600 cache events, so a long session cannot grow without limit.
The file is the durable record; the buffer is only what the window can show.
`Pause` stops recording without losing what is already on screen.

### Exporting a call

`Export` in the header writes the selected call to a file. The file is the same
JSONL the day file holds: one header line naming the mode, then that trace's
spans, so the CLI and the MCP server read it with no changes:

```bash
npm run debug -- trace 7e0c7e14-b760-455d-b56f-1cd077f6774f --dir C:\Users\me\Desktop\trace
```

- The trace comes out of the in-memory ring, not the day file. The ring is what
  the window is showing, and a trace that started before midnight lives in two
  day files.
- The path comes from the native save dialog and the write happens in Rust, so
  the renderer never chooses a path. Cancelling the dialog writes nothing and
  shows nothing, because nothing happened.
- The default name is `debug-YYYY-MM-DD.jsonl`, dated from the trace's first
  span. The CLI only reads files with that shape
  (`isTraceFileName` in `scripts/lib/debug-core.mjs`), so a name carrying the
  channel, like `accounts-groups-2026-12-01T19-42-56.jsonl`, would be skipped by
  `--dir`. The channel and the clock go in the dialog title and in the file's
  header instead (`channel`, `traceId`), where a folder of exports stays
  readable.
- The mode follows the file's mode: `CROWN_BOOKS_DEBUG_TRACE=shapes` exports
  shapes. A machine that keeps values off disk must not hand them out through a
  button. The header line says which mode the file holds.

## 7. CPU profiler

### Why the spans are not enough

The debugger records what crosses a boundary: a renderer call, the Rust command,
each statement. A 405ms block on the Company page has none of those inside it —
its only request finishes in 98ms. The rest is React rendering, layout, paint and
plain JavaScript. No amount of span capture will show it, because nothing
crossed anything.

The **CPU** tab samples the app window's JavaScript stack instead.

### How it captures

WebView2 exposes Chrome's DevTools protocol in-process, so the backend drives it
through `ICoreWebView2::CallDevToolsProtocolMethod`. No remote debugging port is
needed, and it works in an ordinary `tauri dev` session. The only domain used is
`Profiler`:

| Call | Why |
|---|---|
| `Profiler.enable` | make the domain available |
| `Profiler.setSamplingInterval` | 1ms by default, clamped to 0.1–10ms |
| `Profiler.start` | begin sampling |
| `Profiler.stop` | return the raw `Profiler.Profile` |

The command runs the blocking protocol call on a blocking thread. `with_webview`
waits for the main thread and the DevTools callback is delivered there, so
waiting on the main thread would deadlock.

Recording is manual on purpose. Start, reproduce the slow screen in the app
window, Stop. Recording continuously would mostly capture idle time and change
the thing it measures. The profile's own clock (`startTime` to `endTime`) is
used for the duration, not the wall clock that includes the stop round trip.

### What the window shows

- A category split: JavaScript, native (style/layout/paint), GC, idle.
- A flame chart: width is time, depth is the stack. Contiguous samples of the
  same function merge into one rectangle; a gap means the stack really did get
  shallower. Idle is hidden by default and can be turned back on.
- A self-time table: every function ranked by time with it on top of the stack,
  with total time beside it. Clicking a row highlights that function across the
  chart. The table is the accessible equivalent of the chart.
- A header line naming the function with the most self time, which is usually
  the answer before reading anything else.

The analysis in `src/renderer/src/debug/cpu.ts` is pure: one pass over the
samples builds the flame rectangles, the self-time rows and the category totals.
The view caps what it paints at 4,000 frames and 80 table rows, and says so
instead of silently truncating.

### Where profiles go

Every Stop writes one file to `<data dir>/logs/cpu/` and keeps the newest 12.
The name is `cpu-YYYY-MM-DDTHH-MM-SS-mmm.json` and the body is:

```json
{
  "kind": "cpu-profile",
  "capturedAt": 1764,
  "durationMs": 405.2,
  "samplingIntervalUs": 1000,
  "profile": { "nodes": [], "samples": [] }
}
```

The raw `profile` is untouched, so the file also opens in Chrome DevTools. A
manual **Export** writes a copy wherever the person chooses. A failed write is
logged and does not lose the profile that is already on screen.

### For agents

The MCP server reads the same files:

| Tool | Answers |
|---|---|
| `cpu_profiles` | Which recordings exist, with their length and sample count. |
| `cpu_profile` | One profile: category split, top self time, heaviest stack. Optional `fromMs`/`toMs`. |
| `cpu_hotspots` | Functions ranked by self time, optionally in a window and one category. |

`cpu_hotspots` is the tool for "what was the main thread doing during that
400ms block": pass the window in milliseconds from the start of the recording.
The window clips each sample, so the percentages are of the window, not the whole
recording.

From the terminal:

```bash
npm run debug -- cpu                       # recent profiles
npm run debug -- cpu <file>                # categories, hotspots, stack
npm run debug -- cpu <file> --from-ms 120 --to-ms 520
```

`npm run debug -- doctor` lists the CPU directory and the newest profile beside
the trace counts.

## 8. For agents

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
| `debug_cache` | Cache events during a trace, or in a time window. Association is by time, so the answer is "during", not "caused by". |
| `debug_search` | Which traces contain a string. |
| `debug_errors` | What failed in the last day. |
| `debug_doctor` | Where traces come from, whether any exist, and which payload mode wrote them. |

Every tool is read-only. The server never writes to the app's data directory.
The CPU tools (`cpu_profiles`, `cpu_profile`, `cpu_hotspots`) are described in
section 7; they read `<logs>/cpu` and never write either.

### CLI

```bash
npm run debug                         # recent traces
npm run debug -- trace <traceId>      # call tree with payloads
npm run debug -- span <spanId>        # one span, raw
npm run debug -- sql <traceId>        # statements and timings
npm run debug -- cache <traceId>      # cache events during that trace
npm run debug -- search "account_groups"
npm run debug -- errors
npm run debug -- cpu                  # recent CPU profiles
npm run debug -- cpu <file>           # categories, hotspots, heaviest stack
npm run debug -- doctor
```

Options: `--dir`, `--dev`, `--release`, `--since 10m`, `--channel`,
`--kind rpc|sql|query`, `--limit`, `--json`, `--payloads`.

A trace exported from the window (see section 6) is written as
`debug-YYYY-MM-DD.jsonl`, so point `--dir` at the folder it was saved in:
`npm run debug -- trace <traceId> --dir <folder>`. The MCP server reads the same
file the same way.

## 9. Files

| File | Role |
|---|---|
| `src-tauri/src/debug/mod.rs` | Chooses `live` or `off` by build profile. |
| `src-tauri/src/debug/live.rs` | Span stack, ring buffer, JSONL writer, event emitter, SQL hook, trace export. |
| `src-tauri/src/debug/cpu.rs` | Main-thread sampling over WebView2's DevTools protocol, the recording state machine, and the profile write. |
| `src-tauri/src/debug/off.rs` | No-op surface for release builds. |
| `src/renderer/debug.html` | Entry for the debugger window. A build input only when `CROWN_DEBUGGER=1`. |
| `src/renderer/src/debug/debug-main.tsx` | Mounts the debugger alone. |
| `src/renderer/src/debug/hooks.ts` | Always-compiled seam the RPC bridge and the work spans call. |
| `src/renderer/src/debug/traces.ts` | `TracedQueryClient` and `TracedMutationCache`, which open a work span per query and mutation. Dev only. |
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
| `src/renderer/src/debug/cpu.ts` | Pure CPU profile analysis: flame frames, self time, categories. |
| `src/renderer/src/debug/CpuPanel.tsx` | The CPU tab: Start/Stop, flame chart, self-time table. |
| `scripts/lib/debug-core.mjs` | Pure parser and projections shared by the CLI and MCP. |
| `scripts/lib/cpu-core.mjs` | Reads CPU profile files and produces the MCP/CLI report. |
| `scripts/debug.mjs` | Terminal reader. |
| `scripts/debug-mcp.mjs` | MCP stdio server. |

Trace files: `<data dir>\logs\debug-YYYY-MM-DD.jsonl`, three days retained. CPU
profiles: `<data dir>\logs\cpu\cpu-YYYY-MM-DDTHH-MM-SS-mmm.json`, newest 12
retained. A debug build uses `%APPDATA%\Crown Books Dev`, an installed release
`%APPDATA%\Crown Books`, so the two never mix.

## 10. Tests

- `src-tauri/src/debug/live.rs` - a statement inside a span is written as its
  child, with expanded parameters; a statement outside a span is not written;
  shapes mode keeps structure and redacts party names, GSTINs, addresses,
  amounts, SQL literals and error messages, and redacts an unknown field by
  default; the file header records the mode; cache lines are bucketed per key and
  capped; an export holds one header plus that trace's spans and nothing from a
  neighbouring trace, reads the trace out of the ring by id, and follows the
  shapes mode.
- `src-tauri/src/lib.rs` - the debug window loads the bundled page in a packaged
  build even when `devUrl` is present, which is the reported bug as a test.
- `src-tauri/src/debug/cpu.rs` - the protocol order, a second start refused, a
  failed start releasing the claim, a failed stop keeping the recording, interval
  clamping, the profile's own duration, and the file write plus the
  newest-twelve prune.
- `tests/renderer/cpu-profile.test.ts` - category classification, flame merging
  with a real gap when the stack gets shallower, self-time aggregation across
  call sites, a sample-less profile, and a malformed parent cycle.
- `tests/renderer/debug-page.test.tsx` - the model groups and nests spans, and
  the rendered page lists a trace, opens its tree, shows the payload table and
  raw JSON, drills into a statement, shows a JS stack, filters, pauses, nests a
  query above the call through a real `QueryClient`, diffs two pinned traces,
  filters the Cache tab, exports the selected call and names the file, and stays
  silent when the save dialog is cancelled. The CPU tab records, adopts a
  recording that started before the window opened, and keeps the recording when
  Stop fails.
- `tests/shared/debug-core.test.ts` - the CLI parser and projections, including a
  span whose parent is missing (kept as a root, never dropped), the header and
  per-line payload mode, cache lines staying out of the span list, and the cache
  window with its tail.
- `tests/shared/cpu-core.test.ts` - the MCP/CLI profile store and analysis over
  real file bodies, including newest-first ordering, a damaged file being
  skipped, a time window, the heaviest stack and the formatted report.

## 11. Limits and follow-ups

- **`tauri dev`, and a packaged debug build with one flag.** The window loads
  `debug.html` from the Vite server in dev. A packaged debug build
  (`tauri build --debug`) needs `CROWN_DEBUGGER=1` at compile time so Vite emits
  the page and Tauri embeds it. The choice is made by `tauri::is_dev()`, not by
  whether `devUrl` exists, because a packaged build embeds that config too. A
  release build emits no page and creates no window.
- **The debugger window is created on first open, and closing destroys it.**
  Issue #46 asked whether the window could be created lazily. It can: the
  window built by `open_debug_window` navigates and renders in well under a
  second, measured in section 4. A debug run that never opens the debugger now
  owns no webview, and reopening after a close builds a fresh window that
  backfills the ring as it stands. The two fallbacks the issue listed,
  `about:blank` plus `navigate` and a dev-only config overlay, were not needed:
  the first window is created after the event loop starts and still loads.
- **The window's own `Close` button does nothing in the debug window.** It calls
  `getCurrentWindow().close()`, and the capability set behind `core:default`
  does not include `core:window:allow-close`, so the call is rejected with
  "window.close not allowed" and the page swallows it. The title-bar X closes the
  window and destroys it. The fix is one permission in
  `src-tauri/capabilities/default.json`, which is outside the debugger module.
- **A work span attaches only during the synchronous prefix.** A query or
  mutation opens a span, and the RPC bridge takes it as the parent while the
  wrapped function runs synchronously. Browsers have no `AsyncLocalStorage`, so a
  call made after an `await` inside that function becomes a trace root. The tree
  builder already handles an orphan, so this degrades instead of disappearing.
  A query that is a cache hit opens no child and the span is dropped.
- **No Rust backtraces.** Capturing one per command costs more than the work
  being measured and would distort every duration. The module dispatch chain is
  visible from the channel name.
- **Trace payloads are redacted on request, not by default.**
  `CROWN_BOOKS_DEBUG_TRACE=shapes` makes the file record structure and types
  instead of values, and redacts SQL literals in the statement text, which
  `sqlite3_expanded_sql` inlines. The window keeps full payloads because it reads
  the ring and the events, not the file. `route` and `stack` stay readable in
  shapes mode, because they are navigation and source locations, and a route can
  contain a record id. The file header records which mode wrote it.
- **No rewind.** The view is a log of what happened, not a time-travel debugger;
  there is no state restore.
- **Cache events are bounded, not complete.** The file keeps at most one line
  per query key per second, at most 2,000 keys and 2,000 lines per run, with no
  payload. That is roughly 600 KB in the worst case. Mutations only would lose
  the invalidations, which are exactly the stale-list signal.
- **CPU profiling is Windows/WebView2 only.** It uses
  `ICoreWebView2::CallDevToolsProtocolMethod`; the non-Windows path returns an
  error. The app targets Windows, so this is a portability note rather than a
  current gap.
- **A CPU profile attributes time to functions, not screens.** The recording has
  no route field. Correlate its `capturedAt` with the trace groups, or record
  only the slow screen; `cpu_hotspots --from-ms/--to-ms` is how a long capture is
  narrowed. Native frames are the browser's style, layout and paint, not
  profiler overhead.
- **Sampling is manual and has a cost.** 1ms is the default and is clamped to
  0.1–10ms. A long recording captures idle time and enough samples to make the
  analysis itself noticeable; stop when the screen settles. The recording button
  is deliberately not a toggle that survives a reload.
- **Profiles are large and raw.** A ten-second recording can be several MB. The
  store keeps the newest 12 and does not compress; Export is for keeping one
  longer.
