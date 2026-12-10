import { Constants } from "../Constants.js";
import { ModuleSettings } from "../settings/ModuleSettings.js";
import { GemConsequenceModel } from "../../domain/gems/events/GemConsequenceModel.js";

/**
 * Whether a gem automation's own macro may run here (a port of SC Resources'
 * ConditionScriptTrust, architecture-cr6.md §7). A script runs on the client
 * that runs the automation, often the GM's; so by default only a script whose
 * exact text a GM approved runs. Approvals are a world setting, and the GM
 * gives one by saving the script in the gem's editor, which only a GM opens.
 *
 * The setting holds the whole list, so two writes that each read it and add
 * one text would keep only the last. One client writes it, the active GM; a
 * GM who is not it asks it through the module's query. It writes in a queue,
 * adds what is missing to the list as stored when it writes, and reads it
 * back, so every approval it confirmed is kept. On Foundry v13 a query does
 * not name its sender, so there the GM writes the list itself.
 *
 * The world's setting can instead let every script run, or none.
 */
export class GemEventScriptTrust {
  /** Most scripts a world keeps approved; the oldest go first. */
  static LIMIT = 500;
  static QUERY = `${Constants.MODULE_ID}.approveGemEventScripts`;
  /** Tries to store what is missing before giving up, should another client write the list meanwhile. */
  static ATTEMPTS = 3;
  /** Most texts one request approves. */
  static BATCH = 20;
  static #queue = Promise.resolve();
  static #registered = false;

  /** Lets the active GM write approvals other GMs ask for. */
  static register() {
    if (GemEventScriptTrust.#registered) return;
    GemEventScriptTrust.#registered = true;
    Hooks.once("init", () => {
      globalThis.CONFIG.queries ??= {};
      CONFIG.queries[GemEventScriptTrust.QUERY] = (payload, context) => GemEventScriptTrust.handleQuery(payload, context);
    });
  }

  /** "approved" | "all" | "off". */
  static mode() {
    return ModuleSettings.getGemEventScriptMode();
  }

  /** @returns {null|"script-disabled"|"script-unapproved"} Why the script may not run, or null when it may. */
  static blocked(script) {
    const mode = GemEventScriptTrust.mode();
    if (mode === "off") return "script-disabled";
    if (mode === "all") return null;
    return GemEventScriptTrust.isApproved(script) ? null : "script-unapproved";
  }

  /** "approved" | "unapproved" | "script-disabled", for the editor. */
  static state(script) {
    const blocked = GemEventScriptTrust.blocked(script);
    if (!blocked) return "approved";
    return blocked === "script-disabled" ? "script-disabled" : "unapproved";
  }

  static isApproved(script) {
    const text = String(script ?? "").trim();
    return !text || ModuleSettings.getGemEventApprovedScripts().includes(text);
  }

  /** Only a GM approves: gem automations are only edited by one. */
  static canApprove(user = globalThis.game?.user) {
    return user?.isGM === true;
  }

  /**
   * Approves a script's exact text, for a GM. Resolves to whether it is
   * stored as approved once the writer confirms it.
   */
  static async approve(script) {
    const text = String(script ?? "").trim();
    if (!text) return true;
    if (text.length > GemConsequenceModel.MAX_SCRIPT_LENGTH) return false;
    if (GemEventScriptTrust.isApproved(text)) return true;
    if (!GemEventScriptTrust.canApprove()) return false;
    const writer = globalThis.game?.users?.activeGM ?? null;
    const senderKnown = Number(globalThis.game?.release?.generation) >= 14;
    if (!writer || writer.id === globalThis.game?.user?.id || !senderKnown || typeof writer.query !== "function") {
      return GemEventScriptTrust.#write([text]);
    }
    try {
      const result = await writer.query(GemEventScriptTrust.QUERY, { scripts: [text] });
      return result?.ok === true && result.approved === true;
    } catch (error) {
      console.warn(`[${Constants.MODULE_ID}] gem script approval request failed`, error);
      return false;
    }
  }

  /** Another GM asked this client to store approvals; the query's sender, never the payload, authorizes it. */
  static async handleQuery(payload, { user: sender } = {}) {
    // Never this client's own user: a query that names no sender (v13) is refused.
    if (!GemEventScriptTrust.canApprove(sender ?? null)) return { ok: false, reason: "permission" };
    const texts = Array.isArray(payload?.scripts) ? payload.scripts : [];
    const scripts = texts.filter((text) => typeof text === "string").map((text) => text.trim())
      .filter((text) => text && text.length <= GemConsequenceModel.MAX_SCRIPT_LENGTH).slice(0, GemEventScriptTrust.BATCH);
    if (!scripts.length || scripts.length !== texts.length) return { ok: false, reason: "invalid-request" };
    return { ok: true, approved: await GemEventScriptTrust.#write(scripts) };
  }

  /** Stores texts in the queue, one write at a time; resolves to whether all of them are stored. */
  static #write(scripts) {
    const run = GemEventScriptTrust.#queue.then(() => GemEventScriptTrust.#store(scripts));
    GemEventScriptTrust.#queue = run.catch(() => {});
    return run.catch((error) => {
      console.warn(`[${Constants.MODULE_ID}] gem scripts could not be approved`, error);
      return false;
    });
  }

  static async #store(scripts) {
    for (let attempt = 0; attempt < GemEventScriptTrust.ATTEMPTS; attempt += 1) {
      const stored = ModuleSettings.getGemEventApprovedScripts();
      const missing = scripts.filter((text) => !stored.includes(text));
      if (!missing.length) return true;
      const kept = stored.filter((text) => !missing.includes(text));
      await ModuleSettings.setGemEventApprovedScripts([...kept, ...missing].slice(-GemEventScriptTrust.LIMIT));
    }
    const stored = ModuleSettings.getGemEventApprovedScripts();
    return scripts.every((text) => stored.includes(text));
  }
}
