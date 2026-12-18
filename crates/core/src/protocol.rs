//! JSON protocol exchanged over MSFS CommBus between the Rust WASM backend
//! and the TypeScript EFB UI.

use serde::{Deserialize, Serialize};

use crate::settings::Settings;
use crate::trigger::{ConditionStatus, Waypoint};

/// CommBus event name: EFB -> WASM commands.
pub const EVENT_UI_TO_WASM: &str = "MPAUSEATTOD_CMD";
/// CommBus event name: WASM -> EFB state snapshots.
pub const EVENT_WASM_TO_UI_STATE: &str = "MPAUSEATTOD_STATE";
/// CommBus event name: WASM -> EFB notification when a condition triggers.
pub const EVENT_WASM_TO_UI_FIRED: &str = "MPAUSEATTOD_FIRED";

/// Commands sent from the EFB app to the Rust WASM backend.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum UiCommand {
    /// Request an immediate [`BackendSnapshot`].
    GetState,
    /// Save updated settings (when disarmed).
    SaveSettings { settings: Settings },
    /// Arm the monitor with the given settings and EFB-resolved waypoints.
    Arm {
        settings: Settings,
        wpt: Option<Waypoint>,
        tod_point: Option<Waypoint>,
    },
    /// Disarm the monitor.
    Disarm,
}

/// Live state snapshot broadcast from the Rust WASM backend to the EFB app.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackendSnapshot {
    pub version: String,
    pub armed: bool,
    pub paused: bool,
    pub message: String,
    pub settings: Settings,
    pub statuses: Vec<ConditionStatus>,
    /// Set when the latest transition was a trigger firing in ActivePause mode,
    /// telling the EFB to invoke Active Pause via the toolbar listener.
    pub request_active_pause: bool,
}

/// Payload broadcast on [`EVENT_WASM_TO_UI_FIRED`] when a condition pauses the sim.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FiredEvent {
    pub reason: String,
    pub request_active_pause: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_arm_command() {
        let cmd = UiCommand::Arm {
            settings: Settings::default(),
            wpt: None,
            tod_point: Some(Waypoint {
                id: "KSEA".into(),
                kind: "airport".into(),
                lat: 47.45,
                lon: -122.31,
                elevation_ft: Some(433.0),
            }),
        };
        let json = serde_json::to_string(&cmd).unwrap();
        let parsed: UiCommand = serde_json::from_str(&json).unwrap();
        match parsed {
            UiCommand::Arm { tod_point, .. } => assert_eq!(tod_point.unwrap().id, "KSEA"),
            _ => panic!("wrong variant"),
        }
    }
}
