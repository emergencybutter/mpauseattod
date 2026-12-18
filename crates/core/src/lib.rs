//! Simulator-independent core of Pause at ToD for MSFS 2024.
//!
//! Nothing in this crate talks to MSFS directly: the WASM module samples the
//! sim into an [`AircraftState`] and feeds it to a [`Monitor`], which decides
//! when to pause. That keeps every heuristic unit-testable with `cargo test`.

pub mod geo;
pub mod protocol;
pub mod settings;
pub mod trigger;

pub use protocol::{BackendSnapshot, UiCommand};
pub use settings::{AltRef, Direction, PauseMode, Settings};
pub use trigger::{AircraftState, ConditionKind, ConditionStatus, Fired, Monitor, Waypoint};
