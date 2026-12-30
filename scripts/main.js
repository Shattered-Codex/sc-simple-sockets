import { Constants } from "./core/Constants.js";
import { GemSheetExtension } from "./core/GemSheetExtension.js";
import { ItemSocketExtension } from "./core/ItemSocketExtension.js";
import { ActorGemBadges } from "./core/ui/ActorGemBadges.js";
import { ActorGemFormulaUI } from "./core/ui/ActorGemFormulaUI.js";
import { GemLifecycleService } from "./domain/gems/GemLifecycleService.js";
import { ModuleSettings } from "./core/settings/ModuleSettings.js";
import { ModuleSettingsRegistrar } from "./core/settings/ModuleSettingsRegistrar.js";
import { LootActivitiesExtension } from "./domain/gems/LootActivitiesExtension.js";
import { GemLootTypeExtension } from "./domain/gems/GemLootTypeExtension.js";
import { ItemActivityBadges } from "./core/ui/ItemActivityBadges.js";
import { GemPoolMarksUI } from "./core/ui/GemPoolMarksUI.js";
import { SocketConsumptionService } from "./core/services/SocketConsumptionService.js";
import { GemRecoveryService } from "./core/services/GemRecoveryService.js";
import { SocketConsumptionTargetUI } from "./core/ui/SocketConsumptionTargetUI.js";
import { TransferFilterUI } from "./core/ui/TransferFilterUI.js";
import { SocketTooltipUI } from "./core/ui/SocketTooltipUI.js";
import { MacroAPI } from "./core/api/MacroAPI.js";
import { SocketAPI } from "./core/api/SocketAPI.js";
import { TidyIntegration } from "./core/integration/TidyIntegration.js";
import { GemDetailsUI } from "./core/ui/GemDetailsUI.js";
import { GemSocketDescriptionUI } from "./core/ui/GemSocketDescriptionUI.js";
import { SocketDescriptionsUI } from "./core/ui/SocketDescriptionsUI.js";
import { GemDamageService } from "./domain/gems/GemDamageService.js";
import { DamageRollGemLayout } from "./core/ui/DamageRollGemLayout.js";
import { ActivityTransferService } from "./core/services/ActivityTransferService.js";
import { maybeShowSupportCard } from "./core/support/supportCard.js";
import { DataMigration } from "./core/migration/DataMigration.js";
import { ItemSheetSync } from "./core/support/ItemSheetSync.js";
import { DebugTrace } from "./core/support/DebugTrace.js";
import { ScMoreActivitiesIntegration } from "./core/integrations/sc-more-activities/ScMoreActivitiesIntegration.js";
import { SocketRollDataService } from "./core/services/SocketRollDataService.js";
import { SocketEffectFormulaService } from "./core/services/SocketEffectFormulaService.js";
import { SocketUsesBridgeService } from "./core/services/SocketUsesBridgeService.js";
import { SocketCountUsesService } from "./core/services/SocketCountUsesService.js";
import { SocketUsesUI } from "./core/ui/SocketUsesUI.js";
import { BrokenGemUI } from "./core/ui/BrokenGemUI.js";
import { GemConcealmentService } from "./domain/gems/GemConcealmentService.js";
import { HiddenSocketContentIntegration } from "./core/integration/HiddenSocketContentIntegration.js";
import { GemEventPromptService } from "./core/services/GemEventPromptService.js";
import { GemEventRestService } from "./core/services/GemEventRestService.js";
import { GemEventIndex } from "./core/services/GemEventIndex.js";
import { GemEventCoordinator } from "./core/services/GemEventCoordinator.js";
import { GemEventHitPointSource } from "./core/services/GemEventHitPointSource.js";
import { GemEventTemporaryService } from "./core/services/GemEventTemporaryService.js";
import { GemEventTurnSource } from "./core/services/GemEventTurnSource.js";
import { GemActivityConsequence } from "./core/services/GemActivityConsequence.js";
import { GemEventScriptTrust } from "./core/services/GemEventScriptTrust.js";
import { GemEventsRenderSync } from "./core/ui/GemEventsRenderSync.js";
import { UiThemeService } from "./core/ui/UiThemeService.js";

const gemSheet = new GemSheetExtension();
const itemSocketSheet = new ItemSocketExtension();
const lifecycle = new GemLifecycleService();
MacroAPI.register();
SocketAPI.register();
ScMoreActivitiesIntegration.register();
SocketConsumptionService.register();
GemRecoveryService.register();
SocketUsesBridgeService.register();
GemEventPromptService.register();
GemEventIndex.register();
GemEventCoordinator.register();
GemEventRestService.register();
GemEventHitPointSource.register();
GemEventTemporaryService.register();
GemEventTurnSource.register();
GemActivityConsequence.register();
GemEventScriptTrust.register();
TidyIntegration.register({
  gemSheetExtension: gemSheet,
  itemSocketExtension: itemSocketSheet
});

Hooks.once("init", async function() {
  if (Constants.isDebugEnabled()) {
    console.log(`${Constants.MODULE_ID} | init`);
  }
  const settings = new ModuleSettingsRegistrar();

  // Everything below runs synchronously before the first `await` so that
  // CONFIG.Item.dataModels.loot is patched and all settings are registered
  // before Foundry creates item instances and before `setup`/`ready` fire.
  // Foundry does NOT await async hook callbacks, so anything after an `await`
  // may execute after later hooks have already run.
  settings.registerSettings();
  GemLootTypeExtension.ensure();
  LootActivitiesExtension.ensure();
  SocketRollDataService.activate();
  SocketEffectFormulaService.activate();
  GemConcealmentService.activate();

  await foundry.applications.handlebars.loadTemplates([
    `modules/${Constants.MODULE_ID}/templates/item-socket-details-toggle.hbs`,
    `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/socket-slot-effect.hbs`,
    `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/socket-extraction-effect.hbs`,
    `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/socket-gem-reload-effect.hbs`,
    `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/socket-gem-repair-effect.hbs`,
    `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/socket-gem-reset-effect.hbs`,
    `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/socket-recharge-effect.hbs`,
    `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/socket-pool-recharge-effect.hbs`,
    `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/slot-picker.hbs`,
    // Gem events (#67): the Events pane and its partials are used as partials by +Details.
    `modules/${Constants.MODULE_ID}/templates/gem-events/events-pane.hbs`,
    `modules/${Constants.MODULE_ID}/templates/gem-events/events-pane-automation.hbs`,
    `modules/${Constants.MODULE_ID}/templates/gem-events/events-pane-consequence.hbs`
  ]);

  await settings.register();
});

Hooks.once("setup", () => {
  if (Constants.isDebugEnabled()) {
    console.log(`${Constants.MODULE_ID} | setup`);
  }
  // World settings are loaded here: no window of the module opens without its theme.
  UiThemeService.applyStored();

  gemSheet.applyChanges();
  itemSocketSheet.applyChanges();
  ActorGemBadges.activate();
  ActorGemFormulaUI.activate();
  ItemActivityBadges.activate();
  // Gem events (#67): which of a gem's effects and activities only go to the item when chosen.
  GemPoolMarksUI.activate();
  HiddenSocketContentIntegration.activate();
  SocketConsumptionTargetUI.activate();
  TransferFilterUI.activate();
  SocketTooltipUI.activate();
  GemDetailsUI.activate();
  GemSocketDescriptionUI.activate();
  SocketDescriptionsUI.activate();
  ItemSheetSync.activate();
  // Gem events (#67): an edit re-renders only the +Details part of the gem's open sheets.
  GemEventsRenderSync.activate();
  DebugTrace.activate();
  // Idempotent retry for environments where the Item document class was not
  // published yet during init. Normal dnd5e initialization activates it above.
  SocketRollDataService.activate();
  SocketEffectFormulaService.activate();
  SocketUsesUI.activate();
  BrokenGemUI.activate();
  GemConcealmentService.activate();
  // Must register before Automated Conditions 5e (ready / midi-qol.midiReady):
  // AC5e snapshots config.rolls in its preRollDamage handler and later truncates
  // the rolls back to that snapshot, dropping gem rolls appended after it.
  GemDamageService.activate();
});

Hooks.once("ready", async () => {
  await DataMigration.run();
  const mode = ModuleSettings.getGemRollLayoutMode();
  DamageRollGemLayout.activate({ mode });
  await maybeShowSupportCard();
});

Hooks.on("preUpdateItem", (item, changes, options) => {
  try {
    DebugTrace.log("main.preUpdateItem", {
      item: DebugTrace.describeItem(item),
      actor: DebugTrace.describeActor(item?.actor ?? item?.parent),
      changes: DebugTrace.describeChanges(changes),
      options: DebugTrace.describeOptions(options)
    });
    lifecycle.handlePreUpdate(item, changes, options);
    SocketCountUsesService.rebaseSpentForSocketChange(item, changes);
  } catch (e) {
    console.error(`[${Constants.MODULE_ID}] handlePreUpdate failed:`, e);
  }
});

// Identifying an item also identifies the gems socketed into it. Only the
// client that made the change writes, so the update happens once.
Hooks.on("updateItem", async (item, changes, _options, userId) => {
  if (changes?.system?.identified !== true || userId !== game.userId) return;
  try {
    await GemConcealmentService.identifyHostGems(item);
  } catch (e) {
    console.error(`[${Constants.MODULE_ID}] failed to identify socketed gems:`, e);
  }
});

Hooks.on("updateItem", async (item, changes, options) => {
  try {
    DebugTrace.log("main.updateItem.start", {
      item: DebugTrace.describeItem(item),
      actor: DebugTrace.describeActor(item?.actor ?? item?.parent),
      changes: DebugTrace.describeChanges(changes),
      options: DebugTrace.describeOptions(options)
    });
    SocketUsesUI.refreshCountUses(item, changes);
    await lifecycle.handleItemUpdated(item, changes, options);
    await ActivityTransferService.reconcileDerivedActivities(item, changes, options);
    DebugTrace.log("main.updateItem.done", {
      item: DebugTrace.describeItem(item),
      actor: DebugTrace.describeActor(item?.actor ?? item?.parent)
    });
  } catch (e) {
    console.error(`[${Constants.MODULE_ID}] handleItemUpdated failed:`, e);
  }
});

Hooks.on("preCreateItem", (item, data) => {
  try {
    DebugTrace.log("main.preCreateItem", {
      item: DebugTrace.describeItem(item),
      actor: DebugTrace.describeActor(item?.actor ?? item?.parent),
      dataKeys: Object.keys(data ?? {})
    });
    lifecycle.handlePreCreate(item, data);
  } catch (e) {
    console.error(`[${Constants.MODULE_ID}] handlePreCreate failed:`, e);
  }

});
