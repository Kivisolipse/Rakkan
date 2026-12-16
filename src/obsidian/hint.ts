import { setIcon, type Setting } from "obsidian";
import { t } from "../i18n";

let nextHintId = 0;

/**
 * Put a setting's explanation behind a keyboard-accessible info button next to
 * its name. Activating it toggles a persistent inline disclosure inside the
 * setting row; pressing Escape closes it.
 */
export function hint(setting: Setting, text: string): Setting {
  setting.nameEl.querySelectorAll(".rk-hint").forEach((el) => el.remove());
  setting.infoEl.querySelectorAll(".rk-hint-body").forEach((el) => el.remove());
  const id = `rk-hint-${++nextHintId}`;
  const title = setting.nameEl.textContent?.trim() ?? "";
  const label = title ? t("查看「{name}」说明", { name: title }) : t("查看说明");
  const btn = setting.nameEl.createEl("button", {
    cls: "rk-hint",
    attr: {
      type: "button",
      "aria-expanded": "false",
      "aria-controls": id,
      "aria-label": label,
    },
  });
  setIcon(btn, "info");

  const body = setting.infoEl.createDiv({
    cls: "rk-hint-body setting-item-description",
    text,
    attr: { id, hidden: "" },
  });

  const setOpen = (open: boolean) => {
    btn.setAttribute("aria-expanded", String(open));
    if (open) body.removeAttribute("hidden");
    else body.setAttribute("hidden", "");
  };

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    setOpen(body.hasAttribute("hidden"));
  });
  btn.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !body.hasAttribute("hidden")) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  });
  body.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !body.hasAttribute("hidden")) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btn.focus();
    }
  });

  return setting;
}
