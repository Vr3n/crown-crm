Research about the topic on internet first, and only then you provide solutions.

This is a Tauri 2 desktop application for Windows. The stack is React + Shadcn for
the UI, Rust for the backend, and SQLite through `rusqlite` (bundled). The
Electron app it replaced lives in git history only; `docs/19-tauri-migration.md`
records how the two map onto each other.

You should thoroughly plan everything.

## Versioning

**Never bump the version without asking the owner first. This is a hard rule.**

- Never edit the version in `package.json`, `src-tauri/Cargo.toml`,
  `src-tauri/tauri.conf.json`, `CHANGELOG.md`, or a release tag on your own.
- Never add `feat!`, `BREAKING CHANGE`, or a release commit to steer
  semantic-release to a version that has not been approved.
- Never push a commit that would publish a new GitHub release until the owner
  has approved that exact version and that release.
- Propose the next version, say why, and wait for explicit approval before
  committing or pushing anything that changes it.

Publishing is the version bump. A push to `master` runs semantic-release, which
bumps the version and publishes the release. The 1.0.0 and 1.0.1 releases were
published without that approval and must not be repeated.

1. For UI/UX related queries its always mandatory to use the skills `design-taste-frontend`, `high-end-visual-design`.
2. Implementing the React code it is mandatory to use the `react-patterns` skill with the `tanstack` skills.
3. Read `src-tauri/PORTING.md` before writing any Rust, and `docs/backend-implementation-guidelines.md` for the layering rules.
4. The backend is Rust, not TypeScript. `drizzle`/`drizzle-orm-patterns` apply only to schema questions; the SQL itself is `rusqlite`. The schema and column names are in `docs/02-database-schema.md` and `src-tauri/migrations/`.
5. Read `docs/form-implementation-guideline.md` when building or modifying any capture form or dialog.

Implementing backend, or business logic, follow the steps below — they are mandatory:

1. `docs\` modules should be understood thoroughly, and get better context of our business.
2. use `react-patterns` and `tanstack` skills for the renderer; read `src-tauri/PORTING.md` for the Rust side.
3. Always write tests. Rust unit tests live beside the code; the end-to-end backend test is `src-tauri/tests/rpc_flow.rs`. Renderer tests live in `tests/renderer`.
4. After implementation, review your code again using the appropriate skills, and refactor to improve the code & performance.
5. Write the implementation details in `docs` folder. Give appropriate name with a prefix so it is easier to find the documentation.

## Debugging

A debug build (`tauri dev`, `cargo run`) uses `%APPDATA%\Crown Books Dev`.
The installed release uses `%APPDATA%\Crown Books`. They never share a database.
Persistent logs are JSONL at `<data dir>\logs\app-YYYY-MM-DD.jsonl`. The
renderer and Rust share one trace id per operation.

```bash
npm run logs:doctor            # paths, file count, last error
npm run logs:errors            # errors in the last hour
npm run logs:modules           # counts by module and level
npm run logs -- trace <id>     # every line for one trace
npm run logs -- search "text"  # literal search
npm run logs:tail              # follow the newest file
```

Add logs at module boundaries, not inside loops. Renderer:
`logger.info(module, event, fields, traceId)`. Backend:
`logging::info(module, event, ctx.trace_id(), json!({ ... }))`. Never log a
password, token, secret or PIN. See `docs/27-logging-and-debugging.md`.

For data rather than timing — what a call was given and what it returned, and
the SQL behind it — use the dev-only data-flow debugger. It is compiled out of
release builds.

```bash
npm run debug                          # recent traces
npm run debug -- trace <traceId>       # call tree with raw input and output
npm run debug -- sql <traceId>         # the statements a call ran
npm run debug -- cache <traceId>       # cache events during that trace
npm run debug -- errors                # failing traces
npm run debug -- cpu                   # recent CPU profiles
npm run debug -- cpu <file>            # categories, hotspots, heaviest stack
npm run debug -- doctor                # where the trace and CPU files are
```

In the app: `Ctrl+Shift+D`, or the bug icon in the top bar. It opens in its own
window so you can watch it beside the screen you are reproducing on. Traces are
`<data dir>\logs\debug-YYYY-MM-DD.jsonl`. Set `CROWN_BOOKS_DEBUG_TRACE=shapes` to
keep structure and types instead of values in that file. The **CPU** tab samples
the app window's main thread, which is the only way to see rendering and layout
work that crosses no boundary; each Stop writes `<data dir>\logs\cpu`. An MCP
server (`scripts/debug-mcp.mjs`) exposes the traces and the CPU profiles as tools
(`cpu_profiles`, `cpu_profile`, `cpu_hotspots`). See
`docs/30-data-flow-debugger.md`.
