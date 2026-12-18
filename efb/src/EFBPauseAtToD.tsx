import {
  App,
  AppBootMode,
  AppInstallProps,
  AppSuspendMode,
  AppView,
  AppViewProps,
  Efb,
  RequiredProps,
  TVNode,
} from "@efb/efb-api";
import { FSComponent, VNode } from "@microsoft/msfs-sdk";
import { wasmBridge } from "./bridge";
import { MainPage } from "./Components/MainPage";

import "./EFBPauseAtToD.scss";

declare const BASE_URL: string;

class EFBPauseAtToDView extends AppView<RequiredProps<AppViewProps, "bus">> {
  protected defaultView = "Main";

  protected registerViews(): void {
    this.appViewService.registerPage("Main", () => (
      <MainPage appViewService={this.appViewService} bus={this.props.bus} />
    ));
  }

  public render(): VNode {
    return <div class="pauseattod-app">{super.render()}</div>;
  }
}

class EFBPauseAtToD extends App {
  public get name(): string {
    return "Pause at ToD";
  }

  public get icon(): string {
    return `${BASE_URL}/Assets/app-icon.svg`;
  }

  /** Keep the CommBus listener & notifications alive even while another EFB app is open. */
  public BootMode = AppBootMode.HOT;
  public SuspendMode = AppSuspendMode.SLEEP;

  public async install(props: AppInstallProps): Promise<void> {
    Efb.loadCss(`${BASE_URL}/EFBPauseAtToD.css`);
    if (typeof (window as any).RegisterCommBusListener !== "function") {
      try {
        await Efb.loadJs("coui://html_ui/JS/Services/CommBus.js");
      } catch {
        try {
          await Efb.loadJs("/JS/Services/CommBus.js");
        } catch {
          // wasmBridge will fall back to RegisterViewListener("JS_LISTENER_COMM_BUS").
        }
      }
    }
    wasmBridge.init(props.notificationManager);
    return Promise.resolve();
  }

  public get compatibleAircraftModels(): string[] | undefined {
    return undefined;
  }

  public render(): TVNode<EFBPauseAtToDView> {
    return <EFBPauseAtToDView bus={this.bus} />;
  }
}

Efb.use(EFBPauseAtToD);
