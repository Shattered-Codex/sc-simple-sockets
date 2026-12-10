/** The variables a gem automation's own macro reads, besides those every script macro has. */
const VARIABLES = Object.freeze([
  ["actor", "object", "The actor the automation ran for."],
  ["token", "object", "One of that actor's tokens on the scene, or null."],
  ["speaker", "object", "The chat speaker for that actor."],
  ["character", "object", "The character of the user running it, often the GM's: none."],
  ["gemEvent", "object", "What the automation is answering: gem, item, event and amount."],
  ["scope", "object", "Every variable above, by name."]
].map(([name, kind, description]) => Object.freeze({ name, kind, description })));

/** Foundry's own script macro arguments, which a scope never replaces. */
const RESERVED = Object.freeze(["speaker", "actor", "token", "character", "scope"]);

/**
 * Runs a gem automation's own macro: JavaScript kept in its consequence, as
 * a script macro would run it, with `speaker`, `actor`, `token`, `character`
 * and `scope`, and each of the scope's other variables by name (a copy of SC
 * Resources' InlineMacro, architecture-cr6.md §7). Whether a script may run
 * at all is decided beforehand, by GemEventScriptTrust.
 */
export class GemInlineMacro {
  static get variables() {
    return VARIABLES;
  }

  /** The compiled function, or the syntax error. */
  static compile(script, names = []) {
    const AsyncFunction = (async function () {}).constructor;
    try {
      // Code by design: only a text GemEventScriptTrust lets run reaches this.
      return { ok: true, run: new AsyncFunction(...RESERVED, ...names, `{${String(script ?? "")}\n}`), error: null };
    } catch (error) {
      return { ok: false, run: null, error: String(error?.message ?? error) };
    }
  }

  /** Runs `script` with `scope`'s variables: `actor` and `token` among them, its own the rest. */
  static async execute(script, scope = {}) {
    const { actor = null, token = null, ...rest } = scope;
    const extra = Object.keys(rest).filter((name) => !RESERVED.includes(name) && /^[A-Za-z_$][\w$]*$/.test(name));
    const compiled = GemInlineMacro.compile(script, extra);
    if (!compiled.ok) throw new SyntaxError(compiled.error);
    const ChatMessageClass = globalThis.ChatMessage?.implementation ?? globalThis.ChatMessage;
    const speaker = ChatMessageClass?.getSpeaker?.({ actor, token: token?.document ?? token ?? undefined }) ?? null;
    const character = globalThis.game?.user?.character ?? null;
    const all = { actor, token, speaker, character, ...rest };
    return compiled.run.call(undefined, speaker, actor, token, character, all, ...extra.map((name) => rest[name]));
  }
}
