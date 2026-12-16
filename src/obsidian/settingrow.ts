import { requireApiVersion, type ButtonComponent, type Setting, type SliderComponent } from "obsidian";
import { hint } from "./hint";

/** The slider API of the versions before 1.13, where the value shows only as a tooltip. */
interface TooltipSlider {
  setDynamicTooltip(): unknown;
}

/** Show a slider's value: 1.13 and later show it inline by themselves. */
export function showValue(slider: SliderComponent): SliderComponent {
  if (!requireApiVersion("1.13.0")) (slider as unknown as TooltipSlider).setDynamicTooltip();
  return slider;
}

/** Style a button as destructive; before 1.13 with the class `setWarning` added. */
export function destructive(button: ButtonComponent): ButtonComponent {
  if (requireApiVersion("1.13.0")) return button.setDestructive();
  button.buttonEl.addClass("mod-warning");
  return button;
}

/**
 * One setting row. Obsidian 1.13+ renders it from getSettingDefinitions(),
 * which also feeds the settings search; older versions draw it in display().
 */
export interface Row {
  name: string;
  desc?: string;
  visible?: () => boolean;
  render: (setting: Setting) => void;
}

export interface Group {
  type: "group";
  heading: string;
  items: Row[];
}

export interface RowOptions {
  /** Render `desc` visibly inline via `Setting.setDesc()` instead of behind a disclosure button. */
  inline?: boolean;
}

/** A row whose explanation sits inline (when `options.inline`) or behind an accessible info button; settings search always reads `desc`. */
export function row(name: string, desc: string | undefined, build: (setting: Setting) => unknown, options?: RowOptions): Row {
  return {
    name,
    desc,
    render: (r) => {
      if (desc) {
        if (options?.inline) r.setDesc(desc);
        else hint(r.setDesc(""), desc);
      }
      build(r);
    },
  };
}
