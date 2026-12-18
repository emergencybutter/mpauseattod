//! MSFS 2024 Standalone WASM module for Pause at ToD.
//!
//! Runs continuously in MSFS's WASM engine even when the EFB tablet is closed.
//! Samples aircraft state via SimConnect, evaluates [`mpauseattod_core::Monitor`]
//! at ~10 Hz, pauses the sim when a condition triggers, persists preferences in
//! `\work\mpauseattod.prf`, and exchanges JSON state/commands with the EFB app
//! over MSFS CommBus.

mod ffi;

use std::cell::RefCell;
use std::ffi::{c_char, c_uint, c_void, CStr, CString};

use mpauseattod_core::protocol::{
    BackendSnapshot, FiredEvent, UiCommand, EVENT_UI_TO_WASM, EVENT_WASM_TO_UI_FIRED,
    EVENT_WASM_TO_UI_STATE,
};
use mpauseattod_core::{AircraftState, Monitor, PauseMode, Settings, Waypoint};

const DEF_AIRCRAFT: ffi::DWord = 1;
const REQ_AIRCRAFT: ffi::DWord = 1;

const EVT_PAUSE_STATE: ffi::DWord = 1;
const EVT_FLIGHT_LOADED: ffi::DWord = 2;
const EVT_PAUSE_ON: ffi::DWord = 10;

const PREFS_PATHS: [&str; 2] = ["\\work\\mpauseattod.prf", "/work/mpauseattod.prf"];

/// Well-known MSFS / Working Title VNAV ToD L-Vars checked automatically when
/// `settings.tod_simvar` is empty.
const DEFAULT_TOD_LVARS: [&str; 2] = ["WT_VNAV_TOD_DISTANCE", "XMLVAR_VNAV_TOD_DISTANCE"];

#[repr(C, packed)]
#[derive(Clone, Copy, Default)]
struct RawAircraftData {
    lat_deg: f64,
    lon_deg: f64,
    alt_msl_ft: f64,
    alt_agl_ft: f64,
    vs_fpm: f64,
    sim_time_s: f64,
    active_pause: f64,
}

enum TodVarSource {
    None,
    LVar(ffi::FsLVarId),
    AVar(ffi::FsAVarId),
    AutoLVars(Vec<ffi::FsLVarId>),
}

struct Armed {
    monitor: Monitor,
    tod_var: TodVarSource,
}

struct Backend {
    h_sim: ffi::Handle,
    settings: Settings,
    armed: Option<Armed>,
    sim_paused: bool,
    active_pause: bool,
    message: String,
    last_state: AircraftState,
    last_eval_sim_time: f64,
    frame_counter: u32,
    unit_number: ffi::FsUnitId,
    unit_nm: ffi::FsUnitId,
    lvar_armed: ffi::FsLVarId,
    lvar_toggle_arm: ffi::FsLVarId,
}

thread_local! {
    static BACKEND: RefCell<Option<Backend>> = const { RefCell::new(None) };
}

fn cstr(s: &str) -> CString {
    CString::new(s).unwrap_or_else(|_| CString::new("").unwrap())
}

fn load_prefs() -> Settings {
    for path in PREFS_PATHS {
        if let Ok(text) = std::fs::read_to_string(path) {
            return Settings::parse(&text);
        }
    }
    Settings::default()
}

fn save_prefs(settings: &Settings) {
    let data = settings.serialize();
    for path in PREFS_PATHS {
        if std::fs::write(path, &data).is_ok() {
            return;
        }
    }
}

impl Backend {
    fn is_paused(&self) -> bool {
        self.sim_paused || self.active_pause
    }

    fn resolve_tod_var(&self) -> TodVarSource {
        let name = self.settings.tod_simvar.trim();
        if !name.is_empty() {
            if let Some(lvar) = name.strip_prefix("L:").or_else(|| name.strip_prefix("l:")) {
                let c = cstr(lvar.trim());
                let id = unsafe { ffi::fsVarsGetLVarId(c.as_ptr()) };
                if id != ffi::FS_VAR_INVALID_ID {
                    return TodVarSource::LVar(id);
                }
                return TodVarSource::None;
            }
            let avar = name.strip_prefix("A:").or_else(|| name.strip_prefix("a:")).unwrap_or(name).trim();
            let c = cstr(avar);
            let id = unsafe { ffi::fsVarsGetAVarId(c.as_ptr()) };
            if id != ffi::FS_VAR_INVALID_ID {
                return TodVarSource::AVar(id);
            }
            return TodVarSource::None;
        }

        let mut ids = Vec::new();
        for candidate in DEFAULT_TOD_LVARS {
            let c = cstr(candidate);
            let id = unsafe { ffi::fsVarsGetLVarId(c.as_ptr()) };
            if id != ffi::FS_VAR_INVALID_ID {
                ids.push(id);
            }
        }
        if ids.is_empty() {
            TodVarSource::None
        } else {
            TodVarSource::AutoLVars(ids)
        }
    }

    fn read_fms_tod_nm(&self, src: &TodVarSource) -> Option<f64> {
        let mut val = 0.0_f64;
        match src {
            TodVarSource::None => None,
            TodVarSource::LVar(id) => {
                let err = unsafe { ffi::fsVarsLVarGet(*id, self.unit_number, &mut val) };
                (err == ffi::FS_VAR_ERROR_NONE && val.is_finite()).then_some(val)
            }
            TodVarSource::AVar(id) => {
                let unit = if self.unit_nm != ffi::FS_INVALID_UNIT {
                    self.unit_nm
                } else {
                    self.unit_number
                };
                let err = unsafe {
                    ffi::fsVarsAVarGet(
                        *id,
                        unit,
                        ffi::FsVarParamArray::empty(),
                        &mut val,
                        ffi::FS_OBJECT_ID_USER_AIRCRAFT,
                    )
                };
                (err == ffi::FS_VAR_ERROR_NONE && val.is_finite()).then_some(val)
            }
            TodVarSource::AutoLVars(ids) => {
                for id in ids {
                    let err = unsafe { ffi::fsVarsLVarGet(*id, self.unit_number, &mut val) };
                    if err == ffi::FS_VAR_ERROR_NONE && val.is_finite() && val > 0.0 {
                        return Some(val);
                    }
                }
                None
            }
        }
    }

    fn sync_lvars(&self) {
        if self.lvar_armed != ffi::FS_VAR_INVALID_ID {
            let v = if self.armed.is_some() { 1.0 } else { 0.0 };
            unsafe {
                ffi::fsVarsLVarSet(self.lvar_armed, self.unit_number, v);
            }
        }
    }

    fn snapshot(&self, request_active_pause: bool) -> BackendSnapshot {
        let statuses = self
            .armed
            .as_ref()
            .map(|a| {
                let mut st = self.last_state;
                st.fms_tod_nm = self.read_fms_tod_nm(&a.tod_var);
                a.monitor.status(&st)
            })
            .unwrap_or_default();

        BackendSnapshot {
            version: env!("CARGO_PKG_VERSION").to_string(),
            armed: self.armed.is_some(),
            paused: self.is_paused(),
            message: self.message.clone(),
            settings: self.settings.clone(),
            statuses,
            request_active_pause,
        }
    }

    fn broadcast_state(&self, request_active_pause: bool) {
        let snap = self.snapshot(request_active_pause);
        if let Ok(json) = serde_json::to_string(&snap) {
            let ev = cstr(EVENT_WASM_TO_UI_STATE);
            let payload = cstr(&json);
            unsafe {
                ffi::fsCommBusCall(
                    ev.as_ptr(),
                    payload.as_ptr(),
                    payload.as_bytes_with_nul().len() as c_uint,
                    ffi::FS_COMM_BUS_BROADCAST_JS,
                );
            }
        }
    }

    fn broadcast_fired(&self, reason: &str, request_active_pause: bool) {
        let payload = FiredEvent { reason: reason.to_string(), request_active_pause };
        if let Ok(json) = serde_json::to_string(&payload) {
            let ev = cstr(EVENT_WASM_TO_UI_FIRED);
            let c_payload = cstr(&json);
            unsafe {
                ffi::fsCommBusCall(
                    ev.as_ptr(),
                    c_payload.as_ptr(),
                    c_payload.as_bytes_with_nul().len() as c_uint,
                    ffi::FS_COMM_BUS_BROADCAST_JS,
                );
            }
        }
    }

    fn arm(&mut self, settings: Settings, wpt: Option<Waypoint>, tod_point: Option<Waypoint>) {
        self.settings = settings;
        if let Err(e) = self.settings.validate() {
            self.message = format!("Cannot arm: {e}");
            self.broadcast_state(false);
            return;
        }
        if self.settings.wpt_enabled && wpt.is_none() {
            self.message = format!("Cannot arm: waypoint {} not found", self.settings.wpt_id);
            self.broadcast_state(false);
            return;
        }
        if self.settings.tod_enabled && !self.settings.tod_point.trim().is_empty() && tod_point.is_none() {
            self.message = format!("Cannot arm: ToD point {} not found", self.settings.tod_point);
            self.broadcast_state(false);
            return;
        }

        let tod_var = self.resolve_tod_var();
        let monitor = Monitor::new(&self.settings, wpt, tod_point);
        self.armed = Some(Armed { monitor, tod_var });
        self.message.clear();
        save_prefs(&self.settings);
        self.sync_lvars();
        self.broadcast_state(false);
    }

    fn disarm(&mut self, message: &str) {
        self.armed = None;
        self.message = message.to_string();
        self.sync_lvars();
        self.broadcast_state(false);
    }

    fn fire(&mut self, reason: String) {
        let active_pause = self.settings.pause_mode == PauseMode::ActivePause;
        if !active_pause && self.h_sim != 0 {
            unsafe {
                ffi::SimConnect_TransmitClientEvent(
                    self.h_sim,
                    ffi::SIMCONNECT_OBJECT_ID_USER,
                    EVT_PAUSE_ON,
                    1,
                    ffi::SIMCONNECT_GROUP_PRIORITY_HIGHEST,
                    ffi::SIMCONNECT_EVENT_FLAG_GROUPID_IS_PRIORITY,
                );
            }
        }
        self.armed = None;
        self.message = format!("PAUSED: {reason}");
        self.sync_lvars();
        self.broadcast_fired(&reason, active_pause);
        self.broadcast_state(active_pause);
    }

    fn on_aircraft_data(&mut self, raw: RawAircraftData) {
        self.active_pause = raw.active_pause > 0.5;
        self.last_state = AircraftState {
            lat: raw.lat_deg,
            lon: raw.lon_deg,
            alt_msl_ft: raw.alt_msl_ft,
            alt_agl_ft: raw.alt_agl_ft,
            vs_fpm: raw.vs_fpm,
            flight_time_s: raw.sim_time_s,
            fms_tod_nm: None,
        };

        // Check external hardware/keybind toggle L-Var.
        if self.lvar_toggle_arm != ffi::FS_VAR_INVALID_ID {
            let mut toggle = 0.0_f64;
            let err = unsafe { ffi::fsVarsLVarGet(self.lvar_toggle_arm, self.unit_number, &mut toggle) };
            if err == ffi::FS_VAR_ERROR_NONE && toggle > 0.5 {
                unsafe {
                    ffi::fsVarsLVarSet(self.lvar_toggle_arm, self.unit_number, 0.0);
                }
                if self.armed.is_some() {
                    self.disarm("Disarmed.");
                } else {
                    let s = self.settings.clone();
                    self.arm(s, None, None);
                }
            }
        }

        self.frame_counter = self.frame_counter.wrapping_add(1);

        // Evaluate armed conditions at ~10 Hz while unpaused.
        let dt = (raw.sim_time_s - self.last_eval_sim_time).abs();
        let should_eval = dt >= 0.1 || self.frame_counter % 6 == 0;
        if !should_eval {
            return;
        }
        self.last_eval_sim_time = raw.sim_time_s;

        if !self.is_paused() {
            if let Some(armed) = self.armed.as_ref() {
                let mut sample = self.last_state;
                sample.fms_tod_nm = self.read_fms_tod_nm(&armed.tod_var);
                let fired = self.armed.as_mut().and_then(|a| a.monitor.update(&sample));
                if let Some(f) = fired {
                    self.fire(f.reason);
                    return;
                }
            }
        }

        // Push live progress snapshots to the EFB at ~4 Hz while armed.
        if self.armed.is_some() && self.frame_counter % 15 == 0 {
            self.broadcast_state(false);
        }
    }

    fn on_ui_command(&mut self, json: &str) {
        let Ok(cmd) = serde_json::from_str::<UiCommand>(json) else {
            return;
        };
        match cmd {
            UiCommand::GetState => {
                self.broadcast_state(false);
            }
            UiCommand::SaveSettings { settings } => {
                if self.armed.is_none() {
                    self.settings = settings;
                    save_prefs(&self.settings);
                }
                self.broadcast_state(false);
            }
            UiCommand::Arm { settings, wpt, tod_point } => {
                self.arm(settings, wpt, tod_point);
            }
            UiCommand::Disarm => {
                self.disarm("Disarmed.");
            }
        }
    }

    fn on_new_flight(&mut self) {
        if self.armed.is_some() {
            self.disarm("Disarmed: a new flight was loaded.");
        }
    }

    fn on_teleport(&mut self) {
        if let Some(armed) = self.armed.as_mut() {
            armed.monitor.reset_tracking();
        }
    }
}

unsafe extern "C" fn simconnect_dispatch(
    p_data: *mut ffi::SIMCONNECT_RECV,
    _cb_data: ffi::DWord,
    _p_context: *mut c_void,
) {
    if p_data.is_null() {
        return;
    }
    let dw_id = std::ptr::addr_of!((*p_data).dwID).read_unaligned();
    BACKEND.with(|cell| {
        let Ok(mut guard) = cell.try_borrow_mut() else {
            return;
        };
        let Some(backend) = guard.as_mut() else {
            return;
        };
        match dw_id {
            ffi::SIMCONNECT_RECV_ID_SIMOBJECT_DATA => {
                let pkt = p_data as *const ffi::SIMCONNECT_RECV_SIMOBJECT_DATA;
                let req_id = std::ptr::addr_of!((*pkt).dwRequestID).read_unaligned();
                if req_id == REQ_AIRCRAFT {
                    let data_ptr = std::ptr::addr_of!((*pkt).dwData) as *const RawAircraftData;
                    let raw = data_ptr.read_unaligned();
                    backend.on_aircraft_data(raw);
                }
            }
            ffi::SIMCONNECT_RECV_ID_EVENT => {
                let evt = p_data as *const ffi::SIMCONNECT_RECV_EVENT;
                let event_id = std::ptr::addr_of!((*evt).uEventID).read_unaligned();
                let dw_data = std::ptr::addr_of!((*evt).dwData).read_unaligned();
                if event_id == EVT_PAUSE_STATE {
                    let paused = dw_data != 0;
                    if backend.sim_paused != paused {
                        backend.sim_paused = paused;
                        backend.broadcast_state(false);
                    }
                }
            }
            ffi::SIMCONNECT_RECV_ID_EVENT_FILENAME => {
                let evt = p_data as *const ffi::SIMCONNECT_RECV_EVENT;
                let event_id = std::ptr::addr_of!((*evt).uEventID).read_unaligned();
                if event_id == EVT_FLIGHT_LOADED {
                    backend.on_new_flight();
                }
            }
            _ => {}
        }
    });
}

unsafe extern "C" fn comm_bus_callback(buf: *const c_char, buf_size: c_uint, _ctx: *mut c_void) {
    if buf.is_null() || buf_size == 0 {
        return;
    }
    let slice = std::slice::from_raw_parts(buf as *const u8, buf_size as usize);
    // Strip trailing NUL if MSFS includes one in buf_size.
    let trimmed = match slice.iter().position(|&b| b == 0) {
        Some(pos) => &slice[..pos],
        None => slice,
    };
    let Ok(json) = std::str::from_utf8(trimmed) else {
        return;
    };
    BACKEND.with(|cell| {
        if let Ok(mut guard) = cell.try_borrow_mut() {
            if let Some(backend) = guard.as_mut() {
                backend.on_ui_command(json);
            }
        }
    });
}

unsafe extern "C" fn flow_callback(
    event: ffi::FsFlowEvent,
    _buf: *const c_char,
    _buf_size: c_uint,
    _ctx: *mut c_void,
) {
    BACKEND.with(|cell| {
        if let Ok(mut guard) = cell.try_borrow_mut() {
            if let Some(backend) = guard.as_mut() {
                match event {
                    ffi::FS_FLOW_EVENT_FLT_LOADED
                    | ffi::FS_FLOW_EVENT_FLIGHT_START
                    | ffi::FS_FLOW_EVENT_FLIGHT_END
                    | ffi::FS_FLOW_EVENT_BACK_TO_MAIN_MENU => backend.on_new_flight(),
                    ffi::FS_FLOW_EVENT_TELEPORT_DONE => backend.on_teleport(),
                    _ => {}
                }
            }
        }
    });
}

fn add_f64_datum(h: ffi::Handle, name: &str, units: &str) {
    let n = cstr(name);
    let u = cstr(units);
    unsafe {
        ffi::SimConnect_AddToDataDefinition(
            h,
            DEF_AIRCRAFT,
            n.as_ptr(),
            u.as_ptr(),
            ffi::SIMCONNECT_DATATYPE_FLOAT64,
            0.0,
            ffi::SIMCONNECT_UNUSED,
        );
    }
}

#[no_mangle]
pub extern "C" fn module_init() {
    eprintln!("MPauseAtToD: module_init starting");
    let mut h_sim: ffi::Handle = 0;
    let app_name = cstr("MPauseAtToD");
    let hr = unsafe {
        ffi::SimConnect_Open(&mut h_sim, app_name.as_ptr(), std::ptr::null_mut(), 0, 0, 0)
    };
    let init_message = if hr != ffi::S_OK {
        eprintln!("MPauseAtToD: SimConnect_Open failed with hr=0x{:08x}", hr as u32);
        h_sim = 0;
        format!("Cannot arm: SimConnect_Open failed (0x{:08x})", hr as u32)
    } else {
        add_f64_datum(h_sim, "PLANE LATITUDE", "degrees");
        add_f64_datum(h_sim, "PLANE LONGITUDE", "degrees");
        add_f64_datum(h_sim, "INDICATED ALTITUDE", "feet");
        add_f64_datum(h_sim, "PLANE ALT ABOVE GROUND", "feet");
        add_f64_datum(h_sim, "VERTICAL SPEED", "feet per minute");
        add_f64_datum(h_sim, "SIMULATION TIME", "seconds");
        add_f64_datum(h_sim, "IS IN ACTIVE PAUSE", "Bool");

        unsafe {
            ffi::SimConnect_RequestDataOnSimObject(
                h_sim,
                REQ_AIRCRAFT,
                DEF_AIRCRAFT,
                ffi::SIMCONNECT_OBJECT_ID_USER,
                ffi::SIMCONNECT_PERIOD_SIM_FRAME,
                ffi::SIMCONNECT_DATA_REQUEST_FLAG_DEFAULT,
                0,
                0,
                0,
            );

            let ev_pause = cstr("Pause");
            ffi::SimConnect_SubscribeToSystemEvent(h_sim, EVT_PAUSE_STATE, ev_pause.as_ptr());

            let ev_flight = cstr("FlightLoaded");
            ffi::SimConnect_SubscribeToSystemEvent(h_sim, EVT_FLIGHT_LOADED, ev_flight.as_ptr());

            let ev_pause_on = cstr("PAUSE_ON");
            ffi::SimConnect_MapClientEventToSimEvent(h_sim, EVT_PAUSE_ON, ev_pause_on.as_ptr());
        }
        "Pick the conditions, then press Arm.".to_string()
    };

    let unit_number = unsafe { ffi::fsVarsGetUnitId(cstr("number").as_ptr()) };
    let unit_nm = unsafe { ffi::fsVarsGetUnitId(cstr("nautical miles").as_ptr()) };
    let lvar_alive = unsafe { ffi::fsVarsRegisterLVar(cstr("MPAUSEATTOD_WASM_ALIVE").as_ptr()) };
    if lvar_alive != ffi::FS_VAR_INVALID_ID {
        unsafe {
            ffi::fsVarsLVarSet(lvar_alive, unit_number, 1.0);
        }
    }
    let lvar_armed = unsafe { ffi::fsVarsRegisterLVar(cstr("MPAUSEATTOD_ARMED").as_ptr()) };
    let lvar_toggle_arm = unsafe { ffi::fsVarsRegisterLVar(cstr("MPAUSEATTOD_TOGGLE_ARM").as_ptr()) };

    let backend = Backend {
        h_sim,
        settings: load_prefs(),
        armed: None,
        sim_paused: false,
        active_pause: false,
        message: init_message,
        last_state: AircraftState::default(),
        last_eval_sim_time: 0.0,
        frame_counter: 0,
        unit_number,
        unit_nm,
        lvar_armed,
        lvar_toggle_arm,
    };
    backend.sync_lvars();

    BACKEND.with(|cell| {
        *cell.borrow_mut() = Some(backend);
    });

    unsafe {
        let ev_cmd = cstr(EVENT_UI_TO_WASM);
        let ok = ffi::fsCommBusRegister(ev_cmd.as_ptr(), comm_bus_callback, std::ptr::null_mut());
        eprintln!("MPauseAtToD: fsCommBusRegister({EVENT_UI_TO_WASM}) -> {ok}");
        ffi::fsFlowRegister(flow_callback, std::ptr::null_mut());
        if h_sim != 0 {
            ffi::SimConnect_CallDispatch(h_sim, simconnect_dispatch, std::ptr::null_mut());
        }
    }

    // Keep unused import check happy if CStr is ever needed for debug logs.
    let _ = CStr::from_bytes_with_nul(b"\0");
}

#[no_mangle]
pub extern "C" fn module_deinit() {
    BACKEND.with(|cell| {
        if let Some(backend) = cell.borrow_mut().take() {
            save_prefs(&backend.settings);
            unsafe {
                ffi::fsFlowUnregisterAll();
                ffi::fsCommBusUnregisterAll();
                if backend.h_sim != 0 {
                    ffi::SimConnect_Close(backend.h_sim);
                }
            }
        }
    });
}
