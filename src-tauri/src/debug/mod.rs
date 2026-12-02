//! Dev-only data-flow tracing.
//!
//! A trace is one renderer call and the backend work it caused. Every node in
//! it is a span: the renderer call, the Rust command, and each SQL statement the
//! command ran. Spans carry the raw input and output, so the debugger shows what
//! actually crossed the boundary rather than a formatted summary.
//!
//! The module is compiled out of release builds. `live` is the implementation;
//! `off` is the same surface with no-op bodies, so call sites never need a
//! `#[cfg]`. Nothing is allocated, written or emitted when `off` is in use.
//!
//! The JSONL record is the contract shared with `scripts/lib/debug-core.mjs`
//! and the renderer store. Changing a field here means changing both.

#[cfg(debug_assertions)]
mod live;
#[cfg(debug_assertions)]
pub use live::*;

/// Main-thread sampling for the same dev-only debugger. Separate from `live`
/// because a CPU profile is a different record from a span: it is a call tree
/// of samples, not a boundary crossing.
#[cfg(debug_assertions)]
pub mod cpu;

#[cfg(not(debug_assertions))]
mod off;
#[cfg(not(debug_assertions))]
pub use off::*;
