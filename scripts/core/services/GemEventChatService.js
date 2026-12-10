import { Constants } from "../Constants.js";

/**
 * Posts the chat messages of gem events. Messages arrive already rendered
 * (text escaped, tokens filled) from the planner, and are posted by the
 * client that ran the socket operation, once, after the operation's final
 * write succeeded. A message that fails to post is logged: the socket
 * operation already happened and stays.
 */
export class GemEventChatService {
  /**
   * @param {{ content: string, flavor: string, whisper: boolean, recipients?: string[], actor?: Actor|null }[]} messages
   *   A whisper goes to `recipients` when given (a message for the actor's owners), else to the GMs.
   */
  static async post(messages) {
    for (const message of Array.isArray(messages) ? messages : []) {
      try {
        await ChatMessage.create({
          content: message.content,
          flavor: message.flavor,
          speaker: ChatMessage.getSpeaker?.({ actor: message.actor ?? null }) ?? {},
          whisper: message.whisper ? (Array.isArray(message.recipients) ? message.recipients : GemEventChatService.#gmIds()) : []
        });
      } catch (error) {
        console.error(`[${Constants.MODULE_ID}] gem event chat message failed`, error);
      }
    }
  }

  /** The GMs and the actor's owners: who sees an "owner" message. */
  static ownerIds(actor) {
    const users = globalThis.game?.users;
    const list = users ? Array.from(users.contents ?? (typeof users.values === "function" ? users.values() : users)) : [];
    const owners = list.filter((user) => user?.isGM || actor?.testUserPermission?.(user, "OWNER") === true).map((user) => user.id);
    return [...new Set([...GemEventChatService.#gmIds(), ...owners])].filter(Boolean);
  }

  static #gmIds() {
    const recipients = ChatMessage.getWhisperRecipients?.("GM") ?? [];
    return Array.from(recipients, (user) => user?.id).filter(Boolean);
  }
}
