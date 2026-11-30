// The app's windows: what the plugin puts on a body goes into each of them.

import type { App } from "obsidian";

/** The documents of the main window and every popout. */
export function appDocuments(app: App): Document[] {
  const out = new Set<Document>([app.workspace.containerEl.doc]);
  app.workspace.iterateAllLeaves((leaf) => out.add(leaf.view.containerEl.doc));
  return [...out];
}
