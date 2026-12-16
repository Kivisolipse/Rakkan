export class SuggestModal<T> {
  app: unknown;
  limit = 100;
  emptyStateText = "";
  inputEl = { value: "", dispatchEvent: () => true };
  scope = { register: () => {} };

  constructor(app: unknown) {
    this.app = app;
  }

  setPlaceholder(_placeholder: string) {}
  setInstructions(_instructions: unknown[]) {}
  selectActiveSuggestion(_evt: unknown) {}
  onOpen() {}
  onClose() {}
  getSuggestions(_query: string): T[] | Promise<T[]> {
    return [];
  }
}

export const Platform = { isMacOS: false };
export const Keymap = { isModEvent: () => false };
export class MarkdownView {}
