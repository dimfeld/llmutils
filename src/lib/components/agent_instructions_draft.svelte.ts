import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';

/** The state of the instructions editor of one agent. It lives longer than the editor. */
export class AgentInstructionsDraft {
  /** The text of the editor. */
  text = $state('');
  /** The text of the file as last loaded or saved, or null while it is unknown. */
  savedText = $state<string | null>(null);
  loading = $state(false);
  saving = $state(false);
  /** True after a save, until the next edit or load. */
  saved = $state(false);
  loadError = $state<string | null>(null);
  saveError = $state<string | null>(null);

  get unsaved(): boolean {
    return this.savedText !== null && this.text !== this.savedText;
  }

  /** Load the file again, unless that would overwrite unsaved edits. */
  async load(load: () => Promise<string>): Promise<void> {
    if (this.loading || this.saving || this.unsaved) return;
    this.loading = true;
    this.savedText = null;
    this.saved = false;
    this.loadError = null;
    this.saveError = null;
    try {
      const text = await load();
      this.text = text;
      this.savedText = text;
    } catch (err) {
      this.loadError = extractRemoteErrorMessage(err);
    } finally {
      this.loading = false;
    }
  }

  edit(text: string): void {
    this.text = text;
    this.saved = false;
  }

  /** Text that the user types while the save runs stays unsaved. */
  async save(save: (content: string) => Promise<void>): Promise<void> {
    const content = this.text;
    this.saving = true;
    this.saved = false;
    this.saveError = null;
    try {
      await save(content);
      this.savedText = content;
      this.saved = true;
    } catch (err) {
      this.saveError = extractRemoteErrorMessage(err);
    } finally {
      this.saving = false;
    }
  }
}
