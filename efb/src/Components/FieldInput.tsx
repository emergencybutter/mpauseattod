import {
  GamepadUiComponent,
  GamepadUiComponentProps,
  InputsListener,
} from "@efb/efb-api";
import {
  FSComponent,
  MutableSubscribable,
  Subscription,
  UUID,
  VNode,
} from "@microsoft/msfs-sdk";

export interface FieldInputProps extends GamepadUiComponentProps {
  model: MutableSubscribable<string>;
  placeholder?: string;
  maxLength?: number;
  numeric?: boolean;
  charFilter?: (char: string) => boolean;
  onInput?: (element: HTMLInputElement) => void;
  onFocusIn?: () => void;
  onFocusOut?: () => void;
  onKeyDown?: (event: KeyboardEvent) => void;
}

/**
 * Text/numeric input for MSFS 2024 EFB views.
 *
 * Implements the Coherent GT `FOCUS_INPUT_FIELD` / `UNFOCUS_INPUT_FIELD` /
 * `SetInputTextFromOS` / `mousePressOutsideView` protocol used by `@efb/efb-api`'s
 * internal `Input` component, attaches real DOM listeners, and lets
 * `GamepadUiComponent` manage the `disabled` attribute cleanly.
 */
export class FieldInput extends GamepadUiComponent<
  HTMLInputElement,
  FieldInputProps
> {
  private readonly uuid = UUID.GenerateUuid();
  private isFocused = false;
  private backInputId = "";
  private modelSub: Subscription | null = null;

  private readonly dispatchFocusOutEvent = (): void => {
    this.blur();
  };

  private readonly setValueFromOS = (text: string): void => {
    const el = this.gamepadUiComponentRef.instance;
    el.value = text;
    el.dispatchEvent(new InputEvent("change"));
    el.dispatchEvent(new InputEvent("input"));
    el.dispatchEvent(new InputEvent("focusout"));
    el.blur();
  };

  private readonly handleFocus = (): void => {
    if (this.disabled.get()) {
      this.gamepadUiComponentRef.instance.blur();
      return;
    }
    if (this.isFocused) {
      return;
    }
    this.isFocused = true;
    const coherent = (window as any).Coherent;
    if (coherent) {
      coherent.trigger(
        "FOCUS_INPUT_FIELD",
        this.uuid,
        "",
        "",
        "",
        !!this.props.numeric
      );
      coherent.on("mousePressOutsideView", this.dispatchFocusOutEvent);
      coherent.on("SetInputTextFromOS", this.setValueFromOS);
    }
    try {
      this.backInputId = InputsListener.addInputChangeCallback(
        "MENU_CORE",
        "KEY_MENU_SR_BACK",
        (down) => {
          if (down) {
            this.blur();
          }
        }
      );
    } catch {
      this.backInputId = "";
    }
    this.props.onFocusIn?.();
  };

  private readonly handleFocusOut = (): void => {
    if (!this.isFocused) {
      return;
    }
    this.isFocused = false;
    const coherent = (window as any).Coherent;
    if (coherent) {
      coherent.trigger("UNFOCUS_INPUT_FIELD", this.uuid);
      coherent.off("mousePressOutsideView", this.dispatchFocusOutEvent);
      coherent.off("SetInputTextFromOS", this.setValueFromOS);
    }
    if (this.backInputId) {
      try {
        InputsListener.removeInputChangeCallback(this.backInputId);
      } catch {
        // Ignore cleanup failures.
      }
      this.backInputId = "";
    }
    this.props.onFocusOut?.();
  };

  private readonly handleInput = (): void => {
    const el = this.gamepadUiComponentRef.instance;
    let val = el.value;
    if (this.props.maxLength !== undefined && val.length > this.props.maxLength) {
      val = val.slice(0, this.props.maxLength);
      el.value = val;
    }
    if (val !== this.props.model.get()) {
      this.props.model.set(val);
    }
    this.props.onInput?.(el);
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    this.props.onKeyDown?.(event);
  };

  private readonly handleKeyPress = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || !this.props.charFilter) {
      return;
    }
    const keyCode = event.keyCode || event.which;
    if (!this.props.charFilter(String.fromCharCode(keyCode))) {
      event.preventDefault();
    }
  };

  public focus(): void {
    if (!this.disabled.get()) {
      this.gamepadUiComponentRef.instance.focus();
    }
  }

  public blur(): void {
    this.gamepadUiComponentRef.instance.blur();
  }

  public get value(): string {
    return (
      this.gamepadUiComponentRef.getOrDefault()?.value ?? this.props.model.get()
    );
  }

  public onButtonAPressed(): void {
    this.focus();
    super.onButtonAPressed();
  }

  public onAfterRender(node: VNode): void {
    super.onAfterRender(node);
    const el = this.gamepadUiComponentRef.instance;
    if (this.props.maxLength !== undefined) {
      el.maxLength = this.props.maxLength;
    }
    if (this.props.placeholder !== undefined) {
      el.placeholder = this.props.placeholder;
    }

    this.modelSub = this.props.model.sub((val) => {
      if (el.value !== val) {
        el.value = val;
      }
    }, true);

    el.addEventListener("focus", this.handleFocus);
    el.addEventListener("focusout", this.handleFocusOut);
    el.addEventListener("input", this.handleInput);
    el.addEventListener("keydown", this.handleKeyDown);
    el.addEventListener("keypress", this.handleKeyPress);
  }

  public destroy(): void {
    this.modelSub?.destroy();
    this.modelSub = null;
    if (this.isFocused) {
      this.isFocused = false;
      const coherent = (window as any).Coherent;
      if (coherent) {
        coherent.trigger("UNFOCUS_INPUT_FIELD", this.uuid);
        coherent.off("mousePressOutsideView", this.dispatchFocusOutEvent);
        coherent.off("SetInputTextFromOS", this.setValueFromOS);
      }
      if (this.backInputId) {
        try {
          InputsListener.removeInputChangeCallback(this.backInputId);
        } catch {
          // Ignore.
        }
        this.backInputId = "";
      }
    }
    const el = this.gamepadUiComponentRef.getOrDefault();
    if (el) {
      el.removeEventListener("focus", this.handleFocus);
      el.removeEventListener("focusout", this.handleFocusOut);
      el.removeEventListener("input", this.handleInput);
      el.removeEventListener("keydown", this.handleKeyDown);
      el.removeEventListener("keypress", this.handleKeyPress);
    }
    super.destroy();
  }

  public render(): VNode {
    return (
      <input
        id={this.uuid}
        ref={this.gamepadUiComponentRef}
        type="text"
        value={this.props.model.get()}
      />
    );
  }
}
