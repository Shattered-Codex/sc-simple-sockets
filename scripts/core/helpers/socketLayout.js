import { Constants } from "../Constants.js";
import { ModuleSettings } from "../settings/ModuleSettings.js";
import { SocketLimitService } from "../services/SocketLimitService.js";
import { GemResourceService } from "../../domain/gems/GemResourceService.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { canUserSeeSlot, getSlotConfig, resolveSlotFrameImg } from "./socketSlotConfig.js";

export function buildSocketLayoutContext(item, {
  editable = false,
  sockets = [],
  user = globalThis.game?.user
} = {}) {
  // Each control follows its own permission; none shows on a locked sheet.
  const canAddSocketSlot = editable && ModuleSettings.canAddSlot(user)
    && ModuleSettings.isItemSocketableByType(item);
  const canRemoveSocketSlot = editable && ModuleSettings.canRemoveSlot(user);
  const canConfigureSlots = editable && ModuleSettings.canConfigureSlots(user);
  const canRemoveGems = editable && ModuleSettings.canRemoveGem(user);
  // Players never get the identity of a gem that is still unidentified.
  sockets = GemConcealmentService.maskSlots(item, sockets);
  const socketTabLayout = ModuleSettings.getSocketTabLayout();
  const useSocketGridLayout = socketTabLayout === ModuleSettings.SOCKET_TAB_LAYOUT_GRID;
  // The host item has no persistent charge of its own: pools are always derived
  // from the gems currently socketed into it.
  const socketPools = GemResourceService.aggregatePools(
    Array.isArray(sockets) ? sockets.filter((slot) => !slot?.concealed) : []
  );
  const socketResourceRows = (Array.isArray(sockets) ? sockets : []).reduce((rows, slot, index) => {
    const resource = GemResourceService.getSlotResource(slot);
    if (resource && !slot?.concealed && canUserSeeSlot({ ...slot, slotConfig: getSlotConfig(slot) })) {
      rows.push({
        slotNumber: index + 1,
        gemName: String(slot?.gem?.name ?? slot?.name ?? "").trim(),
        gemImg: slot?.gem?.img ?? "",
        resourceKey: resource.key,
        value: resource.value,
        max: resource.max,
        chargesLabel: `${resource.value}/${resource.max}`,
        destroyOnEmpty: resource.destroyOnEmpty === true,
        destroyAtZeroLabel: Constants.localize(
          resource.destroyOnEmpty === true
            ? "SCSockets.SocketPools.DestroyYes"
            : "SCSockets.SocketPools.DestroyNo",
          resource.destroyOnEmpty === true ? "Yes" : "No"
        )
      });
    }
    return rows;
  }, []);

  const visibleSockets = Array.isArray(sockets)
    ? sockets.filter((slot) => canUserSeeSlot({ ...slot, slotConfig: getSlotConfig(slot) }))
    : [];

  return {
    socketLimit: buildSocketLimitContext(item, {
      count: visibleSockets.length,
      canEditOverride: editable && Boolean(user?.isGM)
    }),
    socketPools,
    hasSocketPools: socketPools.length > 0,
    socketResourceRows,
    hasSocketResourceRows: socketResourceRows.length > 0,
    editable,
    canConfigureSlots,
    canToggleSlotVisibility: editable && Boolean(user?.isGM),
    canAddSocketSlot,
    canRemoveSocketSlot,
    canRemoveGems,
    dataEditable: editable ? "true" : "false",
    socketTabLayout,
    socketTabVariant: useSocketGridLayout ? "cauldron" : "default",
    socketTabLayoutClass: `is-layout-${socketTabLayout}`,
    useSocketGridLayout,
    useSocketListLayout: !useSocketGridLayout,
    sockets: Array.isArray(sockets)
      ? sockets.reduce((entries, slot, index) => {
        const slotConfig = getSlotConfig(slot);
        if (!canUserSeeSlot({ ...slot, slotConfig })) {
          return entries;
        }

        const hasGem = Boolean(slot?.gem);
        const tintColor = slotConfig.color;
        const slotMaskStyle = tintColor
          ? `--sc-sockets-slot-color:${tintColor};`
          : "";

        const hiddenTooltip = slotConfig.hidden
          ? Constants.localize("SCSockets.Tooltips.ShowSlot", "Show this slot to players.")
          : Constants.localize("SCSockets.Tooltips.HideSlot", "Hide this slot from players.");
        const destroysGemOnRemoval = slotConfig.deleteGemOnRemoval || ModuleSettings.shouldDeleteGemOnRemoval();
        const removeGemTooltip = destroysGemOnRemoval
          ? Constants.localize("SCSockets.Tooltips.DestroyGem", "Destroy gem")
          : Constants.localize("SCSockets.Tooltips.ExtractGem", "Extract gem");
        const removeGemIcon = destroysGemOnRemoval ? "fa-burst" : "fa-hammer-crash";
        const slotName = String(slot?.name ?? "").trim()
          || Constants.localize("SCSockets.SocketEmptyName", "Empty");
        const gemName = String(slot?.gem?.name ?? "").trim();
        const slotSummary = gemName && gemName !== slotName ? gemName : "";
        const slotAriaLabel = slotSummary ? `${slotName}: ${slotSummary}` : slotName;

        entries.push({
          ...slot,
          destroysGemOnRemoval,
          hidden: slotConfig.hidden,
          hasGem,
          hasSlotTint: Boolean(tintColor),
          index,
          displayIndex: index + 1,
          slotFrameImg: resolveSlotFrameImg({ slotConfig }),
          hasCustomSlotFrame: Boolean(slotConfig.frameImg),
          slotMaskStyle,
          slotColor: tintColor,
          slotConfig,
          removeGemIcon,
          removeGemTooltip,
          visibilityIcon: slotConfig.hidden ? "fa-eye-slash" : "fa-eye",
          visibilityTooltip: hiddenTooltip,
          visibilityLabel: hiddenTooltip,
          gemImg: slot?.gem?.img ?? "",
          gemName,
          gemUuid: "",
          slotName,
          slotSummary,
          slotAriaLabel,
          hostItemUuid: item?.uuid ?? ""
        });
        return entries;
      }, [])
      : []
  };
}

/**
 * Socket count and limit shown in the Sockets tab header. `inherited*` is the
 * limit the item would have without its own override, used as the override
 * field's placeholder.
 */
function buildSocketLimitContext(item, { count, canEditOverride }) {
  const override = SocketLimitService.getItemOverride(item);
  const inherited = SocketLimitService.resolveFor(SocketLimitService.describeItem(item));
  const resolved = SocketLimitService.resolve(item);
  const isUnlimited = resolved.max === Infinity;
  return {
    count,
    max: isUnlimited ? null : resolved.max,
    maxLabel: SocketLimitService.formatLimit(resolved.max),
    source: resolved.source,
    sourceLabel: SocketLimitService.getSourceLabel(resolved.source),
    override: override === null ? "" : override,
    hasOverride: override !== null,
    inheritedLabel: SocketLimitService.formatLimit(inherited.max),
    inheritedSource: inherited.source,
    inheritedSourceLabel: SocketLimitService.getSourceLabel(inherited.source),
    isUnlimited,
    isAtLimit: !isUnlimited && count >= resolved.max,
    canEditOverride
  };
}
