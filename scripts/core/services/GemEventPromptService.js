import { Constants } from "../Constants.js";
import { ItemResolver } from "../ItemResolver.js";
import { SocketStore } from "../SocketStore.js";
import { GemChoicePrompt } from "../ui/GemChoicePrompt.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { GemEventCatalog } from "../../domain/gems/events/GemEventCatalog.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { isInstanceHiddenFor } from "../../domain/gems/events/gemEventText.js";
import { selectionStep, shortDescription, withReserve } from "../../domain/gems/events/gemEventGrants.js";
import { durationText, runtimeLabel } from "./gemEventRuntimeText.js";

/**
 * Asks the right user for a gem event choice (architecture.md §5).
 *
 * The owner of the host item answers: this user when they own it, another
 * active owner, the active GM, or this user when nobody else is online. When
 * the answerer is another user, the request goes through `CONFIG.queries`.
 * The request only carries references; the answering client reads the
 * question and options from the gem itself, checks who sent it (Foundry
 * gives the sender) and that it may answer, and shows the gems as that user
 * may see them.
 */
export class GemEventPromptService {
  static TIMEOUT_MS = 120000;
  /** The request's `event` for a temporary grant (any automation); "inserted" is the gem's grant. */
  static TARGET_TEMPORARY = "temporary";
  /** The asked user's dialog closes this much before the asker stops waiting. */
  static PROMPT_MARGIN_MS = 2000;
  static #registered = false;

  static register() {
    if (GemEventPromptService.#registered) return;
    GemEventPromptService.#registered = true;
    Hooks.once("init", () => {
      globalThis.CONFIG.queries ??= {};
      CONFIG.queries[Constants.QUERY_GEM_EVENT_CHOICE] = (request, context) => (
        GemEventPromptService.handleQuery(request, context)
      );
    });
  }

  /** Who answers a choice for `hostItem`, seen from `user`. */
  static selectAnswerer(hostItem, user = game.user) {
    const isOwner = (candidate) => GemEventPromptService.#isPlayerOwner(hostItem, candidate);
    if (isOwner(user)) return user;
    const owners = GemEventPromptService.#users()
      .filter((candidate) => candidate?.active && isOwner(candidate))
      .sort((left, right) => String(left.id).localeCompare(String(right.id)));
    return owners[0] ?? game.users?.activeGM ?? user;
  }

  /** Whether `user` may answer for `hostItem`: a player owner, or a GM while no player owner is online. */
  static canAnswer(hostItem, user) {
    if (GemEventPromptService.#isPlayerOwner(hostItem, user)) return true;
    if (!user?.isGM) return false;
    return !GemEventPromptService.#users().some((candidate) => (
      candidate?.active && GemEventPromptService.#isPlayerOwner(hostItem, candidate)
    ));
  }

  /** Whether `user` may ask, or answer in advance, for `hostItem`: a GM or an owner. */
  static canRequest(hostItem, user) {
    return Boolean(user?.isGM) || GemEventPromptService.#isOwner(hostItem, user);
  }

  /**
   * Asks for N of `step`'s options (architecture.md §13.5).
   * @param {object} request
   * @param {Item} request.hostItem
   * @param {number} request.slotIndex
   * @param {{ uuid: string }|{ instanceId: string }} request.gemRef  A gem item, or the gem socketed at slotIndex.
   * @param {string} request.event
   * @param {object} request.step  The normalized grant step.
   * @param {number} request.count  N.
   * @param {Object<string, string>} [request.unavailable]  Option id → reason it cannot be granted here.
   * @param {string} [request.mode]  "insert" | "rest" | "temp", for the prompt's wording.
   * @param {string[]} [request.current]  Pre-selected keys (a rest).
   * @param {string} [request.subEvent]  The event behind the pick (a catalog id, e.g. "longRest"), for the title.
   * @param {number} [request.amount]  A temporary grant's hit points lost or regained, for its prompt.
   * @param {boolean} [request.replacing]  Whether the slot's current gem is being replaced.
   * @param {string} [request.gemName]  For the waiting and timeout toasts.
   * @returns {Promise<{ status: "answered", keys, kept, userId } | { status: "cancelled"|"timeout"|"failed", user? }>}
   */
  static async requestSelection({
    hostItem, slotIndex, gemRef, event, step, count, unavailable = {}, mode = "insert", current = null,
    subEvent = null, amount = null, replacing = false, gemName = ""
  }) {
    const target = GemEventPromptService.selectAnswerer(hostItem);
    const payload = {
      requestId: foundry.utils.randomID(),
      hostUuid: hostItem?.uuid ?? null,
      slotIndex,
      gemRef,
      replacing: Boolean(replacing),
      event,
      stepId: step.id,
      count,
      unavailable,
      mode,
      ...(current ? { current } : {}),
      ...(subEvent ? { subEvent } : {}),
      ...(Number.isFinite(amount) ? { amount } : {}),
      optionsHash: GemEventPromptService.optionsHash(step, count)
    };

    let answer;
    if (!target || target.id === game.user?.id) {
      answer = await GemEventPromptService.#answer(payload, { hostItem, allowLastResort: true });
    } else {
      const waiting = ui.notifications?.info?.(runtimeLabel("Toast.Waiting", { user: target.name, gem: gemName }));
      try {
        // The asked user's dialog closes on its own before this query times out.
        answer = await target.query(Constants.QUERY_GEM_EVENT_CHOICE, {
          ...payload,
          timeoutMs: GemEventPromptService.TIMEOUT_MS - GemEventPromptService.PROMPT_MARGIN_MS
        }, {
          timeout: GemEventPromptService.TIMEOUT_MS
        });
      } catch (error) {
        const timedOut = /timed? ?out/i.test(String(error?.message ?? ""));
        if (!timedOut) console.warn(`[${Constants.MODULE_ID}] gem event choice query failed`, error);
        return { status: timedOut ? "timeout" : "failed", user: target };
      } finally {
        // The wait is over, whatever the outcome: the outcome's own notice follows.
        if (waiting) ui.notifications?.remove?.(waiting);
      }
    }

    let expectedUser = target?.id ?? game.user?.id;
    // The asked user cannot open the gem (a GM's private compendium): a GM
    // who asked chooses instead, and the source never goes to that user.
    if (answer?.sourceUnavailable === true && answer.requestId === payload.requestId
      && answer.answeredBy === expectedUser && target && target.id !== game.user?.id && game.user?.isGM) {
      ui.notifications?.info?.(runtimeLabel("Toast.SourceHidden", { user: target.name, gem: gemName }));
      answer = await GemEventPromptService.#answer(payload, { hostItem, allowLastResort: true, asGm: true });
      expectedUser = game.user.id;
    }
    const fromTarget = answer?.requestId === payload.requestId && answer?.answeredBy === expectedUser;
    // The asked user's dialog ran out of time: the same outcome as a query that timed out.
    if (fromTarget && answer.timedOut === true) {
      return { status: "timeout", user: target };
    }
    // "Keep" is the socket's current grant as it is, even short of N (a decided
    // grant partly unavailable here); N exact is for a new pick only.
    const kept = fromTarget && answer.kept === true && Array.isArray(current)
      && GemEventPromptService.#sameKeys(answer.keys, current);
    if (!answer || !fromTarget || (!kept && !GemEventPromptService.#validKeys(answer.keys, step, count, unavailable))) {
      return { status: "cancelled", user: target };
    }
    return { status: "answered", keys: kept ? [...current] : answer.keys, kept, userId: answer.answeredBy };
  }

  /**
   * The query handler, on the client that is asked. Foundry v14 names the
   * sender, who must be a GM or an owner; v13 does not, and then only this
   * client's own checks apply (it may answer, the options are the gem's).
   * The asker accepts the answer only from the user it asked either way.
   */
  static async handleQuery(request, { user: sender } = {}) {
    const hostItem = await GemEventPromptService.#resolveHost(request?.hostUuid);
    if (!hostItem || (sender && !GemEventPromptService.canRequest(hostItem, sender))) return null;
    return GemEventPromptService.#answer(request, { hostItem, allowLastResort: false });
  }

  /** A stable text for a step's options and N, so the asker cannot show other options than the gem's. */
  static optionsHash(step, count) {
    return JSON.stringify([
      count,
      (step?.options ?? []).map((option) => [option.id, option.ref?.type, option.ref?.id, option.label])
    ]);
  }

  /**
   * Shows the prompt on this client. A queried client must be one that may
   * answer; the executor answers itself only when nobody it could ask is
   * online, or (`asGm`) when the user it asked could not open the gem.
   */
  static async #answer(request, { hostItem, allowLastResort, asGm = false }) {
    const user = game.user;
    const mayAnswer = GemEventPromptService.canAnswer(hostItem, user)
      || (allowLastResort && GemEventPromptService.#isLastResort(hostItem, user))
      || (asGm && user?.isGM === true);
    if (!hostItem || !mayAnswer) {
      return null;
    }
    const slots = SocketStore.peekSlots(hostItem);
    const slot = Number.isInteger(request?.slotIndex) ? slots[request.slotIndex] : null;
    const gem = await GemEventPromptService.#resolveGem(request?.gemRef, slot, hostItem);
    if (!gem) {
      // A gem by UUID this user cannot open, not a refusal: the asker may choose instead.
      return request?.gemRef?.uuid ? { requestId: request.requestId, sourceUnavailable: true, answeredBy: user.id } : null;
    }

    // N is the step's own, read from the gem here: the asker's count and hash must both match it.
    const step = GemEventPromptService.#findStep(gem.source, request);
    const count = step?.count;
    if (!step || request?.count !== count || GemEventPromptService.optionsHash(step, count) !== request.optionsHash) return null;
    const unavailable = GemEventPromptService.#unavailable(request?.unavailable, step);
    // A pre-selection is only the grant this socket holds now ("Ask again", a rest).
    const current = Array.isArray(request?.current) ? request.current : null;
    if (current && !GemEventPromptService.#isCurrentGrant(current, request?.gemRef, slot)) return null;

    const concealed = gem.concealed(user);
    const replaced = request.replacing && slot ? GemEventPromptService.#describeSocketed(hostItem, slot, user) : null;
    let timedOut = false;
    const result = await GemChoicePrompt.ask({
      gem: gem.display(user),
      item: { name: hostItem.name },
      actor: hostItem.actor ?? null,
      question: step.question,
      options: step.options.map((option, index) => ({
        key: option.id,
        ...GemEventPromptService.#optionDisplay(gem.data, option, index, concealed),
        kind: option.ref.type,
        unavailable: unavailable[option.id] ? { reason: runtimeLabel(`Unavailable.${unavailable[option.id]}`) } : null
      })),
      count,
      mode: request.mode ?? "insert",
      // A permanent pick is written on the gem: the prompt must not say it ends at extraction.
      permanent: step.type === GemEventSchema.TYPE_GRANT && step.permanence === GemEventSchema.PERMANENCE_PERMANENT,
      ...(current ? { current } : {}),
      // Worded on this client, from the catalog: an unknown id gives no title suffix.
      ...(GemEventCatalog.isAvailable(request?.subEvent)
        ? { event: request.subEvent, eventLabel: runtimeLabel(`Catalog.${request.subEvent}`) }
        : {}),
      // A temporary grant: its duration worded here, and the hit points behind it.
      ...(step.type === GemEventSchema.TYPE_TEMP_GRANT ? { duration: durationText(step.duration) } : {}),
      ...(Number.isFinite(request?.amount) ? { amount: request.amount } : {}),
      replacing: replaced,
      timeoutMs: GemEventPromptService.#promptTimeout(request?.timeoutMs),
      // Called by the dialog when its deadline closes it; its return stays null.
      onTimeout: () => { timedOut = true; }
    });
    if (timedOut) return { requestId: request.requestId, timedOut: true, answeredBy: user.id };
    // Keep: the current grant checked above against the slot, whatever its size.
    if (result?.kept === true && current) return { requestId: request.requestId, keys: [...current], kept: true, answeredBy: user.id };
    const keys = result?.keys;
    if (!GemEventPromptService.#validKeys(keys, step, count, unavailable)) return null;
    return { requestId: request.requestId, keys, kept: false, answeredBy: user.id };
  }

  static #sameKeys(keys, current) {
    return Array.isArray(keys) && keys.length === current.length && keys.every((key) => current.includes(key));
  }

  static #isCurrentGrant(current, gemRef, slot) {
    if (!gemRef?.instanceId || slot?._gemInstanceId !== gemRef.instanceId) return false;
    const keys = GemEventSchema.normalizeInstanceState(slot._gemEvents)?.inserted?.grant?.keys ?? [];
    return current.length === keys.length && current.every((key) => keys.includes(key));
  }

  /** N distinct option ids of the step, none of them unavailable here. */
  static #validKeys(keys, step, count, unavailable = {}) {
    if (!Array.isArray(keys) || keys.length !== count || new Set(keys).size !== keys.length) return false;
    const ids = new Set((step?.options ?? []).map((option) => option.id));
    return keys.every((key) => ids.has(key) && !unavailable[key]);
  }

  /** Only reasons for options of this step, as known codes. */
  static #unavailable(raw, step) {
    const ids = new Set(step.options.map((option) => option.id));
    return Object.fromEntries(Object.entries(raw && typeof raw === "object" ? raw : {})
      .filter(([key, reason]) => ids.has(key) && typeof reason === "string" && /^[a-zA-Z]+$/.test(reason)));
  }

  /**
   * The gem's grant ("inserted") or a temporary grant of any automation the
   * request names. The grant pick of a decided gem is over its decided pool (§16.2).
   */
  static #findStep(source, request) {
    const config = GemEventSchema.read(source);
    if (request?.event === GemEventSchema.EVENT_INSERTED) {
      const step = selectionStep(config, GemEventSchema.readFixed(source));
      return step && step.id === request?.stepId ? step : null;
    }
    if (request?.event !== GemEventPromptService.TARGET_TEMPORARY) return null;
    return config.automations.flatMap((automation) => automation.consequences)
      .find((entry) => entry.id === request?.stepId && entry.type === GemEventSchema.TYPE_TEMP_GRANT) ?? null;
  }

  /**
   * Label, image and a short description of an option. With the gem hidden
   * from this user an automatic label becomes "Option n" and the image and
   * description stay empty (§15.4); an author's label is kept (R4).
   */
  static #optionDisplay(source, option, index, concealed) {
    if (concealed) {
      return { label: option.label || runtimeLabel("Option.Placeholder", { n: index + 1 }), img: "", description: "" };
    }
    const doc = option.ref.type === "activity"
      ? source?.system?.activities?.[option.ref.id]
      : (source?.effects ?? []).find((effect) => effect?._id === option.ref.id);
    const description = option.ref.type === "activity" ? doc?.description?.chatFlavor : doc?.description;
    return {
      label: option.label || doc?.name || option.ref.id,
      img: option.ref.type === "activity" ? GemEventSchema.activityImg(doc) : doc?.img ?? "",
      description: shortDescription(description)
    };
  }

  /** A deadline from the request, kept within the asker's own wait; none when absent. */
  static #promptTimeout(value) {
    const ms = Number(value);
    if (!Number.isFinite(ms) || ms <= 0) return undefined;
    return Math.min(ms, GemEventPromptService.TIMEOUT_MS - GemEventPromptService.PROMPT_MARGIN_MS);
  }

  static #isLastResort(hostItem, user) {
    return GemEventPromptService.selectAnswerer(hostItem, user)?.id === user?.id;
  }

  static async #resolveGem(gemRef, slot, hostItem) {
    if (gemRef?.uuid) {
      const item = await fromUuid(gemRef.uuid).catch(() => null);
      if (!item) return null;
      return {
        source: item,
        data: item._source ?? item.toObject?.() ?? item,
        concealed: (user) => GemConcealmentService.isGemConcealed(item, user),
        display: (user) => GemConcealmentService.isGemConcealed(item, user)
          ? GemEventPromptService.#placeholder()
          : { name: ItemResolver.getSourceMeta(item).name ?? item.name, img: ItemResolver.getSourceMeta(item).img ?? item.img }
      };
    }
    if (gemRef?.instanceId && slot?._gemInstanceId === gemRef.instanceId) {
      const source = ItemResolver.expandSnapshot(slot._gemData ?? null);
      if (!source) return null;
      return {
        source,
        // A decided gem's rejected options are shown from its reserve.
        data: withReserve(source),
        concealed: (user) => isInstanceHiddenFor(hostItem, slot, user),
        display: (user) => GemEventPromptService.#describeSocketed(hostItem, slot, user)
      };
    }
    return null;
  }

  static #describeSocketed(hostItem, slot, user) {
    if (isInstanceHiddenFor(hostItem, slot, user)) return GemEventPromptService.#placeholder();
    const meta = ItemResolver.getSlotGemMeta(slot);
    return { name: meta.name ?? "", img: meta.img ?? "" };
  }

  static #placeholder() {
    return { name: GemConcealmentService.placeholderName(), img: GemConcealmentService.PLACEHOLDER_IMG };
  }

  static async #resolveHost(uuid) {
    if (typeof uuid !== "string" || !uuid) return null;
    return fromUuid(uuid).catch(() => null);
  }

  static #isPlayerOwner(hostItem, user) {
    return Boolean(user) && !user.isGM && GemEventPromptService.#isOwner(hostItem, user);
  }

  static #isOwner(hostItem, user) {
    const document = hostItem?.actor ?? hostItem;
    return Boolean(user) && typeof document?.testUserPermission === "function"
      && document.testUserPermission(user, "OWNER");
  }

  static #users() {
    const users = game.users;
    if (!users) return [];
    return typeof users.filter === "function" ? users.filter(() => true) : Array.from(users.values?.() ?? []);
  }
}
