/**
 * The one contract between the gem events UI and the logic side's writes
 * (GemEventEditorService, askAgain, the step dialog's `apply`):
 *
 * - success: the action resolves to anything else (`undefined`, `true`,
 *   `{ success: true }`, a document…);
 * - refusal: the action resolves to `false` or `{ success: false, message? }`;
 * - failure: the action throws.
 *
 * A refusal and a failure leave the UI showing the stored state: the pane
 * restores its control and the step dialog stays open with its draft.
 *
 * @param {() => unknown} action
 * @returns {Promise<{ ok: boolean, message: string, error?: unknown }>}
 */
export async function runGemEventWrite(action) {
  try {
    const result = await action();
    if (result === false) return { ok: false, message: "" };
    if (result && typeof result === "object" && result.success === false) {
      return { ok: false, message: String(result.message ?? "") };
    }
    return { ok: true, message: "" };
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error ?? ""), error };
  }
}
