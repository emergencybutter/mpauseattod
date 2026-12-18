# Pause at ToD (MSFS 2024)

A Microsoft Flight Simulator 2024 EFB app and Rust Standalone WASM module that pauses the sim when an armed condition comes true — bringing the exact feature set of [pauseattod](https://github.com/emergencybutter/pauseattod) (X-Plane) to MSFS 2024.

## Features

- **Top of descent**: Evaluates three heuristics (inactive below 1,000 ft AGL):
  1. **FMS / VNAV ToD**: Reads a configured `L:` or `A:` variable (`tod_simvar` in preferences), or automatically checks standard Working Title VNAV L-Vars (`L:WT_VNAV_TOD_DISTANCE`, `L:XMLVAR_VNAV_TOD_DISTANCE`) when present.
  2. **Geometric 3:1 rule**: `(altitude − crossing altitude) / 1000 × 3 nm` before the end-of-descent point. Defaults to the active MSFS flight plan destination airport and `field elevation + 1,500 ft` crossing altitude, or any manually entered airport/navaid/fix and altitude (supports `FL350`, `10,000`).
  3. **Descent onset (fallback)**: After ≥ 60 s of level cruise (`|VS| < 300 fpm`) above 5,000 ft AGL, pauses on a sustained descent (`≤ -500 fpm` for 10 s).
- **Near waypoint**: Pauses when great-circle distance to any airport, VOR, NDB, or fix is ≤ N nm. Live debounced MSFS NavDB (`FacilityLoader`) previews as you type.
- **Altitude**: Pauses on an actual crossing (descending, climbing, or either way) in MSL (indicated altitude) or AGL, ignoring > 2,000 ft teleports.
- **Timer**: Pauses after N minutes of unpaused sim time.
- **Pause Mode**: Full **Sim Pause** (`PAUSE_ON`, default — freezes physics, fuel, and autopilot) or **Active Pause**.
- **Background reliability**: Monitoring runs in a Rust Standalone WASM module (`modules/mpauseattod.wasm`), so armed triggers keep watching even when the EFB tablet is closed or switched to another app.
- **Hardware / keybind L-Vars**: Exposes `L:MPAUSEATTOD_ARMED` (read-only) and `L:MPAUSEATTOD_TOGGLE_ARM` (set to `1` to toggle).
- **Persistence**: Settings are saved in MSFS WASM storage (`\work\mpauseattod.prf`), including advanced keys `tod_nm_per_kft`, `tod_simvar`, and `descent_vs_fpm`.

## Architecture

```
crates/core    mpauseattod-core: pure Rust heuristics, great-circle math,
               settings parser, and CommBus JSON protocol (unit-tested).
crates/wasm    mpauseattod-wasm: MSFS 2024 Standalone WASM module
               (wasm32-wasip1) using SimConnect, MSFS CommBus, Vars, and Flow.
efb            MSFS 2024 EFB app (TypeScript + @efb/efb-api + @microsoft/msfs-sdk)
               providing the tablet UI, NavDB FacilityLoader lookups, flight plan
               destination detection, and EFB toast notifications.
xtask          `cargo xtask dist` builds WASM + EFB and generates a ready-to-drop
               MSFS 2024 Community package with layout.json and manifest.json.
```

## Build and install

Prerequisites:
- Stable Rust toolchain with `wasm32-wasip1` target (`rustup target add wasm32-wasip1`)
- Node.js 18+

```powershell
# Run core unit tests
cargo test -p mpauseattod-core

# Install EFB npm dependencies (once)
cd efb; npm install; cd ..

# Build WASM + EFB and assemble Community package in dist/voyagersim-efb-pauseattod
cargo xtask dist

# Or build and install directly into your MSFS 2024 Community folder
cargo xtask dist --install "C:\Path\To\MSFS2024\Community"
```

## License

MIT
