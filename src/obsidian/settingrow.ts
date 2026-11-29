import type { Setting } from "obsidian";
import { hint } from "./hint";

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

/** A row whose explanation sits behind an info icon; the settings search still reads it. */
export function row(name: string, desc: string | undefined, build: (setting: Setting) => unknown): Row {
  return {
    name,
    desc,
    render: (r) => {
      if (desc) hint(r.setDesc(""), desc);
      build(r);
    },
  };
}
