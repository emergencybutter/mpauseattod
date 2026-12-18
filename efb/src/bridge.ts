import { NotificationManager } from "@efb/efb-api";
import { Subject } from "@microsoft/msfs-sdk";
import {
  BackendSnapshot,
  EVENT_UI_TO_WASM,
  EVENT_WASM_TO_UI_FIRED,
  EVENT_WASM_TO_UI_STATE,
  FiredEvent,
  UiCommand,
} from "./types";

interface CommBusLike {
  callWasm(eventName: string, payload: string): void;
  on(eventName: string, callback: (payload: string) => void): void;
}

declare function RegisterCommBusListener(callback?: () => void): CommBusLike;

declare function RegisterViewListener(
  listenerName: string,
  callback?: () => void
): {
  call(eventName: string, ...args: any[]): void;
  on?(eventName: string, callback: (...args: any[]) => void): void;
};

function parseCommBusJson<T>(raw: string): T {
  const cleaned = typeof raw === "string" ? raw.replace(/\0+$/, "") : String(raw);
  return JSON.parse(cleaned) as T;
}

export class WasmBridge {
  private commBus: CommBusLike | null = null;
  private toolbarListener: ReturnType<typeof RegisterViewListener> | null = null;
  private toolbarReady = false;
  private readonly stateListeners = new Set<(snap: BackendSnapshot) => void>();
  private readonly firedListeners = new Set<(ev: FiredEvent) => void>();
  private notificationManager?: NotificationManager;
  private lastSnapshot: BackendSnapshot | null = null;

  public init(notificationManager?: NotificationManager): void {
    this.notificationManager = notificationManager;

    try {
      if (typeof RegisterViewListener === "function") {
        this.toolbarListener = RegisterViewListener(
          "JS_LISTENER_TOOLBAR_PANELS",
          () => {
            this.toolbarReady = true;
          }
        );
      }
    } catch (e) {
      console.error("MPauseAtToD: failed to register toolbar listener", e);
    }

    const onReady = () => {
      const alive = SimVar.GetSimVarValue("L:MPAUSEATTOD_WASM_ALIVE", "number");
      console.log(
        `[MPauseAtToD] CommBus ready (api=${apiUsed}), L:MPAUSEATTOD_WASM_ALIVE=${alive}`
      );
      this.send({ cmd: "get_state" });
    };

    let apiUsed = "none";

    try {
      if (typeof RegisterCommBusListener === "function") {
        apiUsed = "RegisterCommBusListener";
        console.log("[MPauseAtToD] Registering CommBus via RegisterCommBusListener");
        this.commBus = RegisterCommBusListener(onReady);
      } else if (typeof RegisterViewListener === "function") {
        apiUsed = "RegisterViewListener(JS_LISTENER_COMM_BUS)";
        console.log("[MPauseAtToD] Registering CommBus via RegisterViewListener");
        const raw = RegisterViewListener("JS_LISTENER_COMM_BUS", onReady);
        if (raw) {
          this.commBus = {
            callWasm(eventName: string, payload: string): void {
              raw.call("CALL_WASM", eventName, payload);
            },
            on(eventName: string, callback: (payload: string) => void): void {
              raw.on?.(eventName, callback);
            },
          };
        }
      } else {
        console.warn("[MPauseAtToD] Neither RegisterCommBusListener nor RegisterViewListener is defined");
      }

      if (this.commBus) {
        this.commBus.on(EVENT_WASM_TO_UI_STATE, (raw: string) => {
          console.log("[MPauseAtToD] <- WASM STATE:", raw);
          try {
            const snap = parseCommBusJson<BackendSnapshot>(raw);
            this.lastSnapshot = snap;
            this.stateListeners.forEach((cb) => cb(snap));
          } catch (e) {
            console.error("[MPauseAtToD] invalid state JSON", e, raw);
          }
        });
        this.commBus.on(EVENT_WASM_TO_UI_FIRED, (raw: string) => {
          console.log("[MPauseAtToD] <- WASM FIRED:", raw);
          try {
            const ev = parseCommBusJson<FiredEvent>(raw);
            if (ev.request_active_pause) {
              this.triggerActivePause();
            }
            this.showPausedNotification(ev.reason);
            this.firedListeners.forEach((cb) => cb(ev));
          } catch (e) {
            console.error("[MPauseAtToD] invalid fired JSON", e, raw);
          }
        });
        // Retry initial state fetch in case WASM finished init after the EFB loaded.
        window.setTimeout(() => {
          if (!this.lastSnapshot) {
            const alive = SimVar.GetSimVarValue("L:MPAUSEATTOD_WASM_ALIVE", "number");
            console.log(
              `[MPauseAtToD] Retrying get_state after 1s (no snapshot yet, L:MPAUSEATTOD_WASM_ALIVE=${alive})`
            );
            this.send({ cmd: "get_state" });
          }
        }, 1000);
      }
    } catch (e) {
      console.error("[MPauseAtToD] failed to register CommBus listener", e);
    }
  }

  public get isReady(): boolean {
    return this.commBus !== null;
  }

  public get hasBackendSnapshot(): boolean {
    return this.lastSnapshot !== null;
  }

  public get snapshot(): BackendSnapshot | null {
    return this.lastSnapshot;
  }

  public onState(cb: (snap: BackendSnapshot) => void): () => void {
    this.stateListeners.add(cb);
    if (this.lastSnapshot) {
      cb(this.lastSnapshot);
    }
    return () => this.stateListeners.delete(cb);
  }

  public onFired(cb: (ev: FiredEvent) => void): () => void {
    this.firedListeners.add(cb);
    return () => this.firedListeners.delete(cb);
  }

  public send(cmd: UiCommand): void {
    if (!this.commBus) {
      console.warn("[MPauseAtToD] Cannot send command (commBus not ready):", cmd);
      return;
    }
    const payload = JSON.stringify(cmd);
    console.log("[MPauseAtToD] -> WASM:", EVENT_UI_TO_WASM, payload);
    try {
      this.commBus.callWasm(EVENT_UI_TO_WASM, payload);
    } catch (e) {
      console.error("[MPauseAtToD] CommBus send failed", e);
    }
  }

  private triggerActivePause(): void {
    try {
      const already = !!SimVar.GetSimVarValue("A:IS IN ACTIVE PAUSE", "Bool");
      if (already) {
        return;
      }
      if (this.toolbarReady && this.toolbarListener) {
        this.toolbarListener.call("TOOLBAR_SET_ACTIVE_PAUSE", true);
        return;
      }
      const topEngine = (window.top as any)?.engine ?? (window as any).engine;
      if (topEngine && typeof topEngine.trigger === "function") {
        topEngine.trigger("TOOLBAR_SET_ACTIVE_PAUSE", true);
      }
    } catch (e) {
      console.error("MPauseAtToD: failed to trigger active pause", e);
    }
  }

  private showPausedNotification(reason: string): void {
    if (!this.notificationManager) {
      return;
    }
    try {
      this.notificationManager.addNotification({
        uuid: `mpauseattod-${Date.now()}`,
        type: "temporary",
        createdAt: new Date(),
        delayMs: 8000,
        description: `Pause at ToD: ${reason}`,
        style: "warning",
        hide: Subject.create(false),
      });
    } catch (e) {
      console.error("MPauseAtToD: notification failed", e);
    }
  }
}

export const wasmBridge = new WasmBridge();
