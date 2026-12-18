import {
  GamepadUiView,
  RequiredProps,
  TVNode,
  UiViewProps,
} from "@efb/efb-api";
import { EventBus, FSComponent, Subject, VNode } from "@microsoft/msfs-sdk";
import { wasmBridge } from "../bridge";
import { currentAircraftPos, distanceNm, NavService } from "../nav";
import {
  AltRef,
  BackendSnapshot,
  ConditionKind,
  ConditionStatus,
  CROSS_ABOVE_FIELD_FT,
  defaultSettings,
  Direction,
  parseNumber,
  PauseMode,
  Preview,
  Settings,
  thousands,
  Waypoint,
} from "../types";
import { ActionButton } from "./ActionButton";
import { FieldInput } from "./FieldInput";
import "./MainPage.scss";

interface MainPageProps extends RequiredProps<UiViewProps, "appViewService"> {
  bus: EventBus;
}

const LOOKUP_DEBOUNCE_MS = 450;
const FMS_REFRESH_MS = 2500;

const identCharFilter = (c: string): boolean =>
  c.charCodeAt(0) < 32 || /[a-zA-Z0-9]/.test(c);
const altCharFilter = (c: string): boolean =>
  c.charCodeAt(0) < 32 || /[a-zA-Z0-9,.-]/.test(c);
const numCharFilter = (c: string): boolean =>
  c.charCodeAt(0) < 32 || /[0-9.]/.test(c);

const blurOnEnter = (e: KeyboardEvent): void => {
  if (e.key === "Enter") {
    (e.target as HTMLInputElement | null)?.blur();
  }
};

export class MainPage extends GamepadUiView<HTMLDivElement, MainPageProps> {
  public readonly tabName = MainPage.name;

  private readonly nav: NavService;
  private settings: Settings = defaultSettings();
  private armed = false;
  private paused = false;

  // Header subjects
  private readonly statusText = Subject.create("DISARMED");
  private readonly statusClass = Subject.create("status-dot muted");
  private readonly statusLabelClass = Subject.create("status-label muted");
  private readonly armBtnText = Subject.create("Arm");
  private readonly messageText = Subject.create(
    "Pick the conditions, then press Arm."
  );
  private readonly messageClass = Subject.create("message-banner muted");
  private readonly versionText = Subject.create("0.1.0");

  // Card enabled subjects
  private readonly todEnabled = Subject.create(true);
  private readonly wptEnabled = Subject.create(false);
  private readonly altEnabled = Subject.create(false);
  private readonly timerEnabled = Subject.create(false);
  private readonly isArmedSub = Subject.create(false);

  // Input models and component refs
  private readonly todPointModel = Subject.create("");
  private readonly todCrossModel = Subject.create("");
  private readonly todLeadModel = Subject.create(
    String(defaultSettings().tod_lead_nm)
  );
  private readonly wptWithinModel = Subject.create(
    String(defaultSettings().wpt_within_nm)
  );
  private readonly wptIdModel = Subject.create("");
  private readonly altFtModel = Subject.create(
    String(defaultSettings().alt_ft)
  );
  private readonly timerMinModel = Subject.create(
    String(defaultSettings().timer_min)
  );

  private readonly todPointRef = FSComponent.createRef<FieldInput>();
  private readonly todCrossRef = FSComponent.createRef<FieldInput>();
  private readonly todLeadRef = FSComponent.createRef<FieldInput>();
  private readonly wptWithinRef = FSComponent.createRef<FieldInput>();
  private readonly wptIdRef = FSComponent.createRef<FieldInput>();
  private readonly altFtRef = FSComponent.createRef<FieldInput>();
  private readonly timerMinRef = FSComponent.createRef<FieldInput>();

  // Segmented control subjects
  private readonly altDirSub = Subject.create<Direction>("descending");
  private readonly altRefSub = Subject.create<AltRef>("msl");
  private readonly pauseModeSub = Subject.create<PauseMode>("sim_pause");

  // Preview subjects (visible when disarmed)
  private readonly todPreviewText = Subject.create("");
  private readonly todPreviewClass = Subject.create("preview muted");
  private readonly wptPreviewText = Subject.create("");
  private readonly wptPreviewClass = Subject.create("preview muted");

  // Live status & progress subjects (visible when armed)
  private readonly statusTextByKind: Record<ConditionKind, Subject<string>> = {
    top_of_descent: Subject.create(""),
    waypoint: Subject.create(""),
    altitude: Subject.create(""),
    timer: Subject.create(""),
  };
  private readonly progressPctByKind: Record<ConditionKind, Subject<string>> = {
    top_of_descent: Subject.create("0%"),
    waypoint: Subject.create("0%"),
    altitude: Subject.create("0%"),
    timer: Subject.create("0%"),
  };
  private readonly hasProgressByKind: Record<ConditionKind, Subject<boolean>> = {
    top_of_descent: Subject.create(false),
    waypoint: Subject.create(false),
    altitude: Subject.create(false),
    timer: Subject.create(false),
  };

  // Cached NavDB lookups
  private crossText = "";
  private resolvedWpt: Waypoint | null = null;
  private resolvedTodPoint: Waypoint | null = null;
  private fmsArrival: Waypoint | null = null;
  private wptLookupTimer: number | null = null;
  private todLookupTimer: number | null = null;
  private fmsPollTimer: number | null = null;
  private armTimeoutTimer: number | null = null;
  private unsubState: (() => void) | null = null;
  private initialSyncDone = false;

  constructor(props: MainPageProps) {
    super(props);
    this.nav = new NavService(props.bus);
  }

  public onAfterRender(node: VNode): void {
    super.onAfterRender(node);
    this.syncInputsFromSettings();

    this.unsubState = wasmBridge.onState((snap) => this.applySnapshot(snap));
    wasmBridge.send({ cmd: "get_state" });

    this.refreshFmsArrival();
    this.fmsPollTimer = window.setInterval(() => {
      if (!this.armed && this.settings.tod_enabled && !this.settings.tod_point.trim()) {
        this.refreshFmsArrival();
      }
    }, FMS_REFRESH_MS);
  }

  public destroy(): void {
    if (this.unsubState) {
      this.unsubState();
      this.unsubState = null;
    }
    if (this.wptLookupTimer !== null) {
      window.clearTimeout(this.wptLookupTimer);
    }
    if (this.todLookupTimer !== null) {
      window.clearTimeout(this.todLookupTimer);
    }
    if (this.fmsPollTimer !== null) {
      window.clearInterval(this.fmsPollTimer);
    }
    if (this.armTimeoutTimer !== null) {
      window.clearTimeout(this.armTimeoutTimer);
    }
    super.destroy();
  }

  private applySnapshot(snap: BackendSnapshot): void {
    if (this.armTimeoutTimer !== null) {
      window.clearTimeout(this.armTimeoutTimer);
      this.armTimeoutTimer = null;
    }
    this.versionText.set(snap.version);
    const wasArmed = this.armed;
    this.armed = snap.armed;
    this.paused = snap.paused;
    this.isArmedSub.set(snap.armed);

    // Sync settings from WASM on first connect or when armed state changes.
    if (!this.initialSyncDone || (snap.armed && !wasArmed)) {
      this.initialSyncDone = true;
      this.settings = { ...snap.settings };
      this.crossText =
        this.settings.tod_cross_ft !== null
          ? String(Math.round(this.settings.tod_cross_ft))
          : "";
      this.syncInputsFromSettings();
      this.scheduleTodLookup(true);
      this.scheduleWptLookup(true);
    }

    // Header state
    if (this.armed && this.paused) {
      this.statusText.set("ARMED - sim paused");
      this.statusClass.set("status-dot amber");
      this.statusLabelClass.set("status-label amber");
    } else if (this.armed) {
      this.statusText.set("ARMED");
      this.statusClass.set("status-dot green");
      this.statusLabelClass.set("status-label green");
    } else {
      this.statusText.set("DISARMED");
      this.statusClass.set("status-dot muted");
      this.statusLabelClass.set("status-label muted");
    }

    this.armBtnText.set(this.armed ? "Disarm" : "Arm");

    // Banner message
    if (!this.armed && snap.message) {
      this.messageText.set(snap.message);
      if (snap.message.startsWith("Cannot")) {
        this.messageClass.set("message-banner bad");
      } else if (snap.message.startsWith("PAUSED")) {
        this.messageClass.set("message-banner amber");
      } else {
        this.messageClass.set("message-banner muted");
      }
    } else {
      this.messageText.set("");
      this.messageClass.set("message-banner hidden");
    }

    // Live statuses
    const kinds: ConditionKind[] = [
      "top_of_descent",
      "waypoint",
      "altitude",
      "timer",
    ];
    for (const k of kinds) {
      const st: ConditionStatus | undefined = snap.statuses.find(
        (s) => s.kind === k
      );
      if (st && this.armed) {
        this.statusTextByKind[k].set(st.text);
        if (st.progress !== null && Number.isFinite(st.progress)) {
          this.hasProgressByKind[k].set(true);
          this.progressPctByKind[k].set(`${Math.round(st.progress * 100)}%`);
        } else {
          this.hasProgressByKind[k].set(false);
        }
      } else {
        this.statusTextByKind[k].set("");
        this.hasProgressByKind[k].set(false);
      }
    }
  }

  private readField(
    ref: { getOrDefault(): FieldInput | null },
    model: Subject<string>
  ): string {
    return ref.getOrDefault()?.value ?? model.get();
  }

  private syncInputsFromSettings(): void {
    const s = this.settings;
    this.todEnabled.set(s.tod_enabled);
    this.wptEnabled.set(s.wpt_enabled);
    this.altEnabled.set(s.alt_enabled);
    this.timerEnabled.set(s.timer_enabled);
    this.altDirSub.set(s.alt_dir);
    this.altRefSub.set(s.alt_ref);
    this.pauseModeSub.set(s.pause_mode);

    this.todPointModel.set(s.tod_point);
    this.todCrossModel.set(this.crossText);
    this.todLeadModel.set(String(s.tod_lead_nm));
    this.wptWithinModel.set(String(s.wpt_within_nm));
    this.wptIdModel.set(s.wpt_id);
    this.altFtModel.set(String(s.alt_ft));
    this.timerMinModel.set(String(s.timer_min));
  }

  private readInputsIntoSettings(): string | null {
    const s = this.settings;

    s.tod_point = this.readField(this.todPointRef, this.todPointModel)
      .trim()
      .toUpperCase();

    this.crossText = this.readField(this.todCrossRef, this.todCrossModel).trim();
    if (!this.crossText) {
      s.tod_cross_ft = null;
    } else {
      const parsed = parseNumber(this.crossText);
      if (parsed === null) {
        return "ToD crossing altitude must be a number, or blank for automatic";
      }
      s.tod_cross_ft = parsed;
    }

    const lead = parseNumber(
      this.readField(this.todLeadRef, this.todLeadModel)
    );
    s.tod_lead_nm = lead !== null ? lead : -1;

    const within = parseNumber(
      this.readField(this.wptWithinRef, this.wptWithinModel)
    );
    s.wpt_within_nm = within !== null ? within : -1;

    s.wpt_id = this.readField(this.wptIdRef, this.wptIdModel)
      .trim()
      .toUpperCase();

    const alt = parseNumber(this.readField(this.altFtRef, this.altFtModel));
    if (alt !== null) {
      s.alt_ft = alt;
    }

    const mins = parseNumber(
      this.readField(this.timerMinRef, this.timerMinModel)
    );
    s.timer_min = mins !== null ? mins : -1;

    return null;
  }

  private async onToggleArm(): Promise<void> {
    try {
      if (!wasmBridge.isReady) {
        this.setLocalError("Cannot arm: CommBus listener is not available.");
        return;
      }

      if (this.armed) {
        wasmBridge.send({ cmd: "disarm" });
        return;
      }

      const inputErr = this.readInputsIntoSettings();
      if (inputErr) {
        this.setLocalError(`Cannot arm: ${inputErr}`);
        return;
      }

      if (
        !this.settings.tod_enabled &&
        !this.settings.wpt_enabled &&
        !this.settings.alt_enabled &&
        !this.settings.timer_enabled
      ) {
        this.setLocalError("Cannot arm: Enable at least one condition.");
        return;
      }

      const pos = currentAircraftPos();

      let wpt: Waypoint | null = null;
      if (this.settings.wpt_enabled) {
        if (!this.settings.wpt_id) {
          this.setLocalError("Cannot arm: Enter a waypoint identifier");
          return;
        }
        wpt = await this.nav.findWaypoint(this.settings.wpt_id, pos.lat, pos.lon);
        if (!wpt) {
          this.setLocalError(
            `Cannot arm: waypoint ${this.settings.wpt_id} not found`
          );
          return;
        }
        this.resolvedWpt = wpt;
      }

      let todPoint: Waypoint | null = null;
      if (this.settings.tod_enabled) {
        if (!this.settings.tod_point) {
          todPoint = await this.nav.findFlightPlanArrival(pos.lat, pos.lon);
          this.fmsArrival = todPoint;
        } else {
          todPoint = await this.nav.findWaypoint(
            this.settings.tod_point,
            pos.lat,
            pos.lon
          );
          if (!todPoint) {
            this.setLocalError(
              `Cannot arm: ToD point ${this.settings.tod_point} not found`
            );
            return;
          }
          this.resolvedTodPoint = todPoint;
        }
      }

      wasmBridge.send({
        cmd: "arm",
        settings: { ...this.settings },
        wpt,
        tod_point: todPoint,
      });

      if (this.armTimeoutTimer !== null) {
        window.clearTimeout(this.armTimeoutTimer);
      }
      this.armTimeoutTimer = window.setTimeout(() => {
        this.armTimeoutTimer = null;
        if (!this.armed && !wasmBridge.hasBackendSnapshot) {
          this.setLocalError(
            "Cannot arm: WASM backend (mpauseattod.wasm) did not respond."
          );
        }
      }, 1500);
    } catch (e) {
      console.error("MPauseAtToD: onToggleArm error", e);
      this.setLocalError(`Cannot arm: ${String(e)}`);
    }
  }

  private setLocalError(msg: string): void {
    this.messageText.set(msg);
    this.messageClass.set("message-banner bad");
  }

  private persistSettings(): void {
    if (!this.armed) {
      this.readInputsIntoSettings();
      wasmBridge.send({ cmd: "save_settings", settings: { ...this.settings } });
    }
  }

  private async refreshFmsArrival(): Promise<void> {
    const pos = currentAircraftPos();
    this.fmsArrival = await this.nav.findFlightPlanArrival(pos.lat, pos.lon);
    this.updateTodPreview();
  }

  private scheduleTodLookup(immediate = false): void {
    if (this.todLookupTimer !== null) {
      window.clearTimeout(this.todLookupTimer);
    }
    const id = this.settings.tod_point.trim().toUpperCase();
    if (!id) {
      this.resolvedTodPoint = null;
      this.updateTodPreview();
      return;
    }
    this.setPreview(this.todPreviewText, this.todPreviewClass, {
      text: "Looking up...",
      tone: "muted",
    });
    const run = async () => {
      const pos = currentAircraftPos();
      this.resolvedTodPoint = await this.nav.findWaypoint(id, pos.lat, pos.lon);
      this.updateTodPreview();
    };
    if (immediate) {
      run();
    } else {
      this.todLookupTimer = window.setTimeout(run, LOOKUP_DEBOUNCE_MS);
    }
  }

  private scheduleWptLookup(immediate = false): void {
    if (this.wptLookupTimer !== null) {
      window.clearTimeout(this.wptLookupTimer);
    }
    const id = this.settings.wpt_id.trim().toUpperCase();
    if (!id) {
      this.resolvedWpt = null;
      this.wptPreviewText.set("");
      return;
    }
    this.setPreview(this.wptPreviewText, this.wptPreviewClass, {
      text: "Looking up...",
      tone: "muted",
    });
    const run = async () => {
      const pos = currentAircraftPos();
      this.resolvedWpt = await this.nav.findWaypoint(id, pos.lat, pos.lon);
      if (!this.resolvedWpt) {
        this.setPreview(this.wptPreviewText, this.wptPreviewClass, {
          text: `${id} not found`,
          tone: "bad",
        });
      } else {
        const d = distanceNm(
          pos.lat,
          pos.lon,
          this.resolvedWpt.lat,
          this.resolvedWpt.lon
        );
        this.setPreview(this.wptPreviewText, this.wptPreviewClass, {
          text: `${this.resolvedWpt.id} - ${this.resolvedWpt.kind} - ${Math.round(d)} nm away`,
          tone: "good",
        });
      }
    };
    if (immediate) {
      run();
    } else {
      this.wptLookupTimer = window.setTimeout(run, LOOKUP_DEBOUNCE_MS);
    }
  }

  private updateTodPreview(): void {
    const manualId = this.settings.tod_point.trim().toUpperCase();
    const point = manualId ? this.resolvedTodPoint : this.fmsArrival;

    if (!manualId && !point) {
      this.setPreview(this.todPreviewText, this.todPreviewClass, {
        text: "Can't determine arrival from flight plan, please enter it manually here.",
        tone: "muted",
      });
      return;
    }
    if (manualId && !point) {
      this.setPreview(this.todPreviewText, this.todPreviewClass, {
        text: `${manualId} not found`,
        tone: "bad",
      });
      return;
    }
    if (!point) {
      return;
    }

    let crossLabel: string;
    const parsedCross = parseNumber(this.crossText);
    if (parsedCross !== null) {
      crossLabel = `cross at ${thousands(parsedCross)} ft`;
    } else if (this.crossText.trim() !== "") {
      this.setPreview(this.todPreviewText, this.todPreviewClass, {
        text: "Crossing altitude must be a number",
        tone: "bad",
      });
      return;
    } else if (point.elevation_ft !== null) {
      crossLabel = `cross at ${thousands(point.elevation_ft + CROSS_ABOVE_FIELD_FT)} ft (field ${thousands(point.elevation_ft)} + ${thousands(CROSS_ABOVE_FIELD_FT)})`;
    } else {
      crossLabel = `cross at ${thousands(CROSS_ABOVE_FIELD_FT)} ft`;
    }

    const pos = currentAircraftPos();
    const d = distanceNm(pos.lat, pos.lon, point.lat, point.lon);
    this.setPreview(this.todPreviewText, this.todPreviewClass, {
      text: `${point.id} - ${point.kind} - ${Math.round(d)} nm away - ${crossLabel}`,
      tone: "good",
    });
  }

  private setPreview(
    textSub: Subject<string>,
    classSub: Subject<string>,
    preview: Preview
  ): void {
    textSub.set(preview.text);
    classSub.set(`preview ${preview.tone}`);
  }

  private renderToggle(
    sub: Subject<boolean>,
    onToggle: (next: boolean) => void
  ): VNode {
    return (
      <ActionButton
        class={{ "toggle-switch": true, on: sub }}
        disabled={this.isArmedSub}
        onClick={() => {
          if (this.armed) {
            return;
          }
          const next = !sub.get();
          sub.set(next);
          onToggle(next);
          this.persistSettings();
        }}
      >
        <span class="toggle-knob" />
      </ActionButton>
    );
  }

  private renderLiveStatus(kind: ConditionKind): TVNode<HTMLDivElement> {
    return (
      <div
        class={this.statusTextByKind[kind].map((t) =>
          t ? "live-status" : "live-status hidden"
        )}
      >
        <div class="live-status-text">{this.statusTextByKind[kind]}</div>
        <div
          class={this.hasProgressByKind[kind].map((has) =>
            has ? "progress-track" : "progress-track hidden"
          )}
        >
          <div
            class="progress-fill"
            style={this.progressPctByKind[kind].map((pct) => `width: ${pct}`)}
          />
        </div>
      </div>
    );
  }

  public render(): TVNode<HTMLDivElement> {
    return (
      <div ref={this.gamepadUiViewRef} class="main-page">
        <div class="header-bar">
          <div class="status-group">
            <span class={this.statusClass} />
            <span class={this.statusLabelClass}>{this.statusText}</span>
          </div>
          <ActionButton
            class={{
              "arm-btn": true,
              arm: this.isArmedSub.map((a) => !a),
              disarm: this.isArmedSub,
            }}
            onClick={() => this.onToggleArm()}
          >
            {this.armBtnText}
          </ActionButton>
        </div>

        <div class={this.messageClass}>{this.messageText}</div>

        <div class="cards-scroll">
          {/* 1. Top of descent */}
          <div
            class={this.todEnabled.map((on) =>
              on ? "condition-card active" : "condition-card"
            )}
          >
            <div class="card-header">
              <div class="card-title-row">
                {this.renderToggle(this.todEnabled, (on) => {
                  this.settings.tod_enabled = on;
                  if (on) {
                    this.scheduleTodLookup(true);
                  }
                })}
                <span class="card-title">Top of descent</span>
              </div>
              <span class="card-subtitle">
                FMS T/D, 3:1 rule or descent onset
              </span>
            </div>
            <div
              class={this.todEnabled.map((on) =>
                on ? "card-body" : "card-body hidden"
              )}
            >
              <div class="field-row">
                <span class="field-label">Reach</span>
                <FieldInput
                  ref={this.todPointRef}
                  class="input-ident"
                  model={this.todPointModel}
                  placeholder="arrival"
                  maxLength={7}
                  disabled={this.isArmedSub}
                  charFilter={identCharFilter}
                  onInput={(el) => {
                    const val = el.value.toUpperCase();
                    if (val !== el.value) {
                      el.value = val;
                      this.todPointModel.set(val);
                    }
                    this.settings.tod_point = val;
                    this.scheduleTodLookup();
                  }}
                  onKeyDown={blurOnEnter}
                  onFocusOut={() => this.persistSettings()}
                />
                <span class="field-label">at</span>
                <FieldInput
                  ref={this.todCrossRef}
                  class="input-short"
                  model={this.todCrossModel}
                  placeholder="auto"
                  maxLength={6}
                  disabled={this.isArmedSub}
                  charFilter={altCharFilter}
                  onInput={(el) => {
                    this.crossText = el.value;
                    this.updateTodPreview();
                  }}
                  onKeyDown={blurOnEnter}
                  onFocusOut={() => this.persistSettings()}
                />
                <span class="field-label">ft MSL</span>
              </div>
              <div class="field-row">
                <span class="field-label">Pause</span>
                <FieldInput
                  ref={this.todLeadRef}
                  class="input-num"
                  model={this.todLeadModel}
                  maxLength={6}
                  numeric
                  disabled={this.isArmedSub}
                  charFilter={numCharFilter}
                  onKeyDown={blurOnEnter}
                  onFocusOut={() => this.persistSettings()}
                />
                <span class="field-label">nm before the top of descent</span>
              </div>
              <div
                class={this.isArmedSub.map((armed) =>
                  armed ? "preview-wrap hidden" : "preview-wrap"
                )}
              >
                <div class={this.todPreviewClass}>{this.todPreviewText}</div>
              </div>
              {this.renderLiveStatus("top_of_descent")}
            </div>
          </div>

          {/* 2. Near waypoint */}
          <div
            class={this.wptEnabled.map((on) =>
              on ? "condition-card active" : "condition-card"
            )}
          >
            <div class="card-header">
              <div class="card-title-row">
                {this.renderToggle(this.wptEnabled, (on) => {
                  this.settings.wpt_enabled = on;
                  if (on) {
                    this.scheduleWptLookup(true);
                  }
                })}
                <span class="card-title">Near waypoint</span>
              </div>
              <span class="card-subtitle">great-circle distance</span>
            </div>
            <div
              class={this.wptEnabled.map((on) =>
                on ? "card-body" : "card-body hidden"
              )}
            >
              <div class="field-row">
                <span class="field-label">Within</span>
                <FieldInput
                  ref={this.wptWithinRef}
                  class="input-num"
                  model={this.wptWithinModel}
                  maxLength={6}
                  numeric
                  disabled={this.isArmedSub}
                  charFilter={numCharFilter}
                  onKeyDown={blurOnEnter}
                  onFocusOut={() => this.persistSettings()}
                />
                <span class="field-label">nm of</span>
                <FieldInput
                  ref={this.wptIdRef}
                  class="input-ident"
                  model={this.wptIdModel}
                  placeholder="ident"
                  maxLength={7}
                  disabled={this.isArmedSub}
                  charFilter={identCharFilter}
                  onInput={(el) => {
                    const val = el.value.toUpperCase();
                    if (val !== el.value) {
                      el.value = val;
                      this.wptIdModel.set(val);
                    }
                    this.settings.wpt_id = val;
                    this.scheduleWptLookup();
                  }}
                  onKeyDown={blurOnEnter}
                  onFocusOut={() => this.persistSettings()}
                />
              </div>
              <div
                class={this.isArmedSub.map((armed) =>
                  armed ? "preview-wrap hidden" : "preview-wrap"
                )}
              >
                <div class={this.wptPreviewClass}>{this.wptPreviewText}</div>
              </div>
              {this.renderLiveStatus("waypoint")}
            </div>
          </div>

          {/* 3. Altitude */}
          <div
            class={this.altEnabled.map((on) =>
              on ? "condition-card active" : "condition-card"
            )}
          >
            <div class="card-header">
              <div class="card-title-row">
                {this.renderToggle(this.altEnabled, (on) => {
                  this.settings.alt_enabled = on;
                })}
                <span class="card-title">Altitude</span>
              </div>
              <span class="card-subtitle">on an actual crossing</span>
            </div>
            <div
              class={this.altEnabled.map((on) =>
                on ? "card-body" : "card-body hidden"
              )}
            >
              <div class="field-row">
                <div class="segmented">
                  {(["descending", "climbing", "either"] as Direction[]).map(
                    (dir) => (
                      <ActionButton
                        class={{
                          "seg-btn": true,
                          selected: this.altDirSub.map((cur) => cur === dir),
                        }}
                        disabled={this.isArmedSub}
                        onClick={() => {
                          if (this.armed) return;
                          this.settings.alt_dir = dir;
                          this.altDirSub.set(dir);
                          this.persistSettings();
                        }}
                      >
                        {dir === "descending"
                          ? "Descending"
                          : dir === "climbing"
                          ? "Climbing"
                          : "Either way"}
                      </ActionButton>
                    )
                  )}
                </div>
              </div>
              <div class="field-row">
                <span class="field-label">through</span>
                <FieldInput
                  ref={this.altFtRef}
                  class="input-short"
                  model={this.altFtModel}
                  maxLength={7}
                  disabled={this.isArmedSub}
                  charFilter={altCharFilter}
                  onKeyDown={blurOnEnter}
                  onFocusOut={() => this.persistSettings()}
                />
                <span class="field-label">ft</span>
                <div class="segmented">
                  {(["msl", "agl"] as AltRef[]).map((ref) => (
                    <ActionButton
                      class={{
                        "seg-btn": true,
                        selected: this.altRefSub.map((cur) => cur === ref),
                      }}
                      disabled={this.isArmedSub}
                      onClick={() => {
                        if (this.armed) return;
                        this.settings.alt_ref = ref;
                        this.altRefSub.set(ref);
                        this.persistSettings();
                      }}
                    >
                      {ref.toUpperCase()}
                    </ActionButton>
                  ))}
                </div>
              </div>
              {this.renderLiveStatus("altitude")}
            </div>
          </div>

          {/* 4. Timer */}
          <div
            class={this.timerEnabled.map((on) =>
              on ? "condition-card active" : "condition-card"
            )}
          >
            <div class="card-header">
              <div class="card-title-row">
                {this.renderToggle(this.timerEnabled, (on) => {
                  this.settings.timer_enabled = on;
                })}
                <span class="card-title">Timer</span>
              </div>
              <span class="card-subtitle">paused time doesn't count</span>
            </div>
            <div
              class={this.timerEnabled.map((on) =>
                on ? "card-body" : "card-body hidden"
              )}
            >
              <div class="field-row">
                <span class="field-label">After</span>
                <FieldInput
                  ref={this.timerMinRef}
                  class="input-num"
                  model={this.timerMinModel}
                  maxLength={6}
                  numeric
                  disabled={this.isArmedSub}
                  charFilter={numCharFilter}
                  onKeyDown={blurOnEnter}
                  onFocusOut={() => this.persistSettings()}
                />
                <span class="field-label">min of sim time</span>
              </div>
              {this.renderLiveStatus("timer")}
            </div>
          </div>

          {/* Pause Mode & About */}
          <div class="footer-bar">
            <div class="pause-mode-row">
              <span class="field-label">Pause mode</span>
              <div class="segmented">
                {(["sim_pause", "active_pause"] as PauseMode[]).map((mode) => (
                  <ActionButton
                    class={{
                      "seg-btn": true,
                      selected: this.pauseModeSub.map((cur) => cur === mode),
                    }}
                    disabled={this.isArmedSub}
                    onClick={() => {
                      if (this.armed) return;
                      this.settings.pause_mode = mode;
                      this.pauseModeSub.set(mode);
                      this.persistSettings();
                    }}
                  >
                    {mode === "sim_pause" ? "Sim Pause" : "Active Pause"}
                  </ActionButton>
                ))}
              </div>
            </div>
            <div class="about-line">
              Pause at ToD v{this.versionText} - Rust WASM + MSFS 2024 EFB -
              L-Vars: MPAUSEATTOD_ARMED / MPAUSEATTOD_TOGGLE_ARM
            </div>
          </div>
        </div>
      </div>
    );
  }
}
