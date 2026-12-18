export type Direction = "descending" | "climbing" | "either";
export type AltRef = "msl" | "agl";
export type PauseMode = "sim_pause" | "active_pause";
export type ConditionKind = "waypoint" | "altitude" | "top_of_descent" | "timer";

export interface Settings {
  wpt_enabled: boolean;
  wpt_id: string;
  wpt_within_nm: number;

  alt_enabled: boolean;
  alt_ft: number;
  alt_dir: Direction;
  alt_ref: AltRef;

  tod_enabled: boolean;
  tod_point: string;
  tod_cross_ft: number | null;
  tod_lead_nm: number;

  timer_enabled: boolean;
  timer_min: number;

  pause_mode: PauseMode;

  tod_nm_per_kft: number;
  tod_simvar: string;
  descent_vs_fpm: number;
}

export interface Waypoint {
  id: string;
  kind: string;
  lat: number;
  lon: number;
  elevation_ft: number | null;
}

export interface ConditionStatus {
  kind: ConditionKind;
  text: string;
  progress: number | null;
}

export interface BackendSnapshot {
  version: string;
  armed: boolean;
  paused: boolean;
  message: string;
  settings: Settings;
  statuses: ConditionStatus[];
  request_active_pause: boolean;
}

export interface FiredEvent {
  reason: string;
  request_active_pause: boolean;
}

export type UiCommand =
  | { cmd: "get_state" }
  | { cmd: "save_settings"; settings: Settings }
  | {
      cmd: "arm";
      settings: Settings;
      wpt: Waypoint | null;
      tod_point: Waypoint | null;
    }
  | { cmd: "disarm" };

export type PreviewTone = "muted" | "good" | "bad";

export interface Preview {
  text: string;
  tone: PreviewTone;
}

export const EVENT_UI_TO_WASM = "MPAUSEATTOD_CMD";
export const EVENT_WASM_TO_UI_STATE = "MPAUSEATTOD_STATE";
export const EVENT_WASM_TO_UI_FIRED = "MPAUSEATTOD_FIRED";

export const CROSS_ABOVE_FIELD_FT = 1500;

export function defaultSettings(): Settings {
  return {
    wpt_enabled: false,
    wpt_id: "",
    wpt_within_nm: 20,
    alt_enabled: false,
    alt_ft: 10000,
    alt_dir: "descending",
    alt_ref: "msl",
    tod_enabled: true,
    tod_point: "",
    tod_cross_ft: null,
    tod_lead_nm: 5,
    timer_enabled: false,
    timer_min: 60,
    pause_mode: "sim_pause",
    tod_nm_per_kft: 3,
    tod_simvar: "",
    descent_vs_fpm: -500,
  };
}

/** Parses numbers tolerating thousands separators and flight levels ("FL350"). */
export function parseNumber(text: string): number | null {
  const t = text.trim().replace(/[,_\s]/g, "");
  if (!t) {
    return null;
  }
  if (/^fl/i.test(t)) {
    const fl = Number(t.slice(2));
    return Number.isFinite(fl) ? fl * 100 : null;
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function thousands(v: number): string {
  return Math.round(v).toLocaleString("en-US");
}
