# Changelog

## Unreleased

### Added

- Added two Gem Events: **Starts its turn** and **Ends its turn**, which run a gem's automation on its bearer's turn in combat.
- Added **Only if it has a maximum** to the **Change a resource** consequence. Enable it to skip resources that are missing or have no maximum. Existing automations keep their current behavior.
- Added compatibility with D&D 5e (`dnd5e`) 6.0.0.
- Added configurable resources to gems, including current and maximum charges and an option to destroy the gem when its charges reach zero.
- Added native dnd5e consumption types for spending socketed charges or entire socketed gems from the source gem, a specific slot, a resource, a gem tag, an exact gem name, or a name pattern.
- Added character-wide charge pools that can draw from equipped socketed items or every socketed item on the same actor, with an optional host-item filter for sets and other custom groupings.
- Added resource and charge displays to the standard dnd5e and Tidy5e item sheets, including direct charge editing from a filled socket.
- Added gem tags and tag helpers for readable socket conditions and automations, including `hasGemTag(tag)` in slot rules and `hasItemGemTag(itemOrUuid, tag)` in the public socket API.
- Added three `sc-more-activities` activity types: Gem Reload, Socket Recharge, and Socket Pool Recharge.
- Added exact-name, name-pattern, automatic, and prompted gem selection for Gem Reload, while preserving item, gem, and socket compatibility rules.
- Added optional checks, formulas, and full-restore modes to the new recharge activities.
- Added a self-target mode to Socket Extraction so an activity can remove a gem from the item that owns it.
- Added locally bundled Game-icons.net artwork for all five socket activity types.
- Added client-side settings to show socketed gem damage in the Formula column of character sheets, with hidden/current, inline, and tooltip layouts plus an option to show the gem image.
- Added Formula and Roll column UI for both the default dnd5e actor sheet and Tidy so gem damage breakdowns and gem attack bonuses can be surfaced without changing the underlying roll pipeline.
- Added automated coverage for socket resources, consumption, character pools, gem tags, activity selection, recharge and reload workflows, socket layout, and the public API.
- Added automatic gem charge recovery with the same periods and profiles as native dnd5e uses: rests (Short/Long Rest, Day, Dawn, Dusk), combat (Initiative, Start/End of Turn, Each Turn), and the manual Recharge d6 check, each recovering all charges, losing all charges, or rolling a custom formula. Recovery applies to socketed gems and to loose gems in the actor's inventory, and is editable on the gem sheet and directly from the socket slot settings of a filled socket.
- Added a Recharge die button that rolls the d6 recharge check (with a chat message) from the gem sheet and from the gem's entry in Socket Descriptions. On a success the gem's configured recovery applies — all charges or a rolled formula amount — using a dedicated d6 threshold field.
- Exposed the complete socket automation surface through `module.api.sockets`, including `canEditSockets`, `removeSlot`, `removeSlotWithContents`, and `updateSlotConfig`.
- Added a per-slot empty socket image, so a single item can mix a battery bay, a rune notch, and a plain socket instead of only tinting the same frame. It is set in Socket Slot Settings (field or click on the slot preview), in the Add Socket prompt, and through `slotConfig.frameImg` in the public API, with a `Default` button that restores the socket artwork shipped with the module. The custom image is used by the Sockets tab, Tidy views, actor badges, socket descriptions, and the `sc-more-activities` pickers.
- Added an optional **gem removal check**, disabled by default. When enabled in Module configuration → Socket rules, a player removing a gem rolls a tool, skill, or ability check (or a flat d20) against a DC that is fixed, a formula (with `@gem.rarity`), or set per gem rarity. A failed check can break the gem, destroy it, or leave it in the socket. GMs skip the roll unless configured otherwise, and a GM can override the DC and the failure outcome of each socket in Socket Slot Settings. The Extract Gem macro rolls the same check.
- Added **broken gems**: a gem broken by a failed removal check returns to the inventory with a cracked overlay over its image and cannot be socketed until repaired. GMs can break or repair a gem from its sheet header or the inventory context menu, and `module.api.sockets` gains `isGemBroken`, `breakGem`, and `repairGem`, plus `isGemDataBroken` and `repairGemData` for integrations that store gems as snapshots.
- Added a **Gem Repair** `sc-more-activities` activity that repairs a broken gem from the user's inventory, with an optional check whose DC can be fixed, a formula, or defined per gem rarity. Each use repairs one gem from a stack, leaving the remaining gems broken.
- Added **unidentified gem concealment**, on by default (Module configuration → Socket rules). While an item is unidentified, players see its socketed gems as "Unidentified Gem" with a placeholder image: the Sockets tab, inventory badges and tooltips, socket descriptions (which only say the gem is not identified), damage and attack breakdowns, activity pickers, and the names of the activities and effects the gem grants are all masked, while the gem keeps working. The same applies to a gem that was itself unidentified when socketed, and an unidentified gem no longer shows its socket description on its own sheet. A gem removed from an unidentified item returns to the inventory unidentified, and identifying the item identifies its gems. Custom slot names are hidden too, and the empty slots of an unidentified item show as plain empty sockets without their custom name or description. GMs always see the real gem.

### Changed
- Split **Edit Socket Permission** into four permissions in Module configuration → Socket rules: add slots and remove slots (Gamemaster by default), and add gems and remove gems (Player by default). A world that had customised the old permission keeps that role on the two slot permissions; the gem permissions start at Player. Configuring a slot follows the add-slots permission, replacing a socketed gem needs both gem permissions, and deleting a filled slot needs the remove-slots and remove-gems permissions. `module.api.sockets.canEditSockets` accepts an `action` (`addSlot`, `removeSlot`, `addGem`, `removeGem`).
- Moved every remaining module option into the Module configuration window: a new **Advanced** tab holds the What's New popup toggle and debug trace logging, so Foundry's module list no longer carries loose Simple Sockets settings.
- Replaced the Documentation and Support settings rows with a single compact strip of links — wiki, Patreon support, and Discord — matching the layout used by SC - More Activities.
- The What's New popup showcase is now dedicated to **SC - Puzzle Engine**, with eight slides taken from its wiki covering puzzle journal pages, the twenty challenge types, attempts and consequences, player solver windows, skill and rhythm challenges, presentation themes, the Puzzle Hub, and canvas triggers with puzzle chaining.
- Redesigned the gem +Details tab into three sub-panes — Combat (attack & crit overrides plus extra damage), Resource, and Tags — switched by pill buttons at the top of the tab, on both the default dnd5e and Tidy5e item sheets. Combat and Resource pills show an amber dot when they hold configured values and the Tags pill shows the tag count, so nothing needs scrolling to be discovered. The active pane is remembered per gem while the world is open.
- Redesigned the Socket Slot Settings window as a master–detail layout in the Shattered Codex verdant theme: a socket rail lists every slot of the item (name, socketed gem, tint, and hidden state) so all slots can be edited in one window, with slot configuration in the middle column and Description/Condition editors in tabbed panes on the right. Edits are kept as drafts while switching slots and saved together with Save and Close.
- Socket Slot Settings now includes tint swatch shortcuts, a gem charge stepper with a capacity bar, an Add Socket button, an unsocket action on the gem row, and click-to-insert variable chips with explanatory tooltips under the condition editor. The empty Contents area also accepts dropping a gem to socket it directly from the window.
- Socketed charge pools are derived from the gems themselves, so extracting and later reinserting a gem preserves its remaining charges.
- Consumption target controls now support the current item, equipped items on the character, or every item on the character, with deterministic item and slot ordering.
- Socket Extraction and Gem Reload can target either the next clicked item or the item that owns the activity where supported.
- Filled sockets keep their configured tint behind the gem image, making special socket types easier to recognize.
- Socket configuration updates perform fewer unnecessary sheet renders.
- Discord release announcements now use the full release commit message, link to the Shattered Codex Download Hub, include the module cover, and use a pink embed card.
- Formula breakdowns now derive from the same socket snapshot and extra-damage collection logic used during gem damage rolls so sheet display stays aligned with the actual socketed gem effects.

### Fixed
- Fixed the **Effects** tab missing for players on Tidy5e item sheets.
- Fixed unsocketed gems losing a recovered charge when combat turns advance quickly.
- Removal checks prevent duplicate rolls on the same slot, leave gems untouched when a roll is cancelled or unavailable, and stop if the original gem is replaced while a roll is pending. Dropping another gem onto a checked socket cannot bypass the removal check.
- Broken and intact gems, and unidentified and identified gems, stay in separate inventory stacks even when they share the same source item.
- Gem repair serializes concurrent repairs, restores stack quantity if returning the repaired gem fails, and refuses to repair a gem removed from the inventory while its check was pending.
- Character sheets now refresh after inserting or removing a gem, including passive bonuses and gems destroyed on removal.
- Failed socket operations now refresh sheets after rollback so the restored gems and effects are displayed correctly.
- A pending removal now stops if another gem replaces the original, even when the original gem needed no removal check.
- Player updates through `module.api.sockets.updateSlotConfig` now preserve the GM's slot visibility, removal DC, and failure outcome settings unless the caller explicitly bypasses permissions.
- `module.api.sockets.removeSlot` now refuses a filled slot with `slot-not-empty` instead of deleting the gem along with it, which also bypassed the remove-gems permission. Use `removeSlotWithContents` to delete a slot together with its gem.
- The Socket Slot activity no longer asks for the remove-gems permission to remove an empty slot, so a player allowed to remove slots can use it without a GM online.
- Fixed Socket Extraction validation when no activity document is available.
- Fixed follow-up clicks leaking through after an item-selection prompt completes.
- Updated support UI and sheet refresh compatibility for Foundry VTT v14 APIs.
- Fixed the +Details tab so the critical threshold, critical multiplier, and attack bonus controls no longer duplicate labels or inject extra interface text into the interface.
- Socketed gem extra damage is no longer dropped from weapon damage rolls when Automated Conditions 5e is active, and gems with a critical multiplier no longer break the Automated Conditions 5e damage dialog.
- Enchantment effects on socketed gems (such as a +1 magical bonus) apply to the host item again with dnd5e 6. Items socketed before this fix are migrated automatically when the GM loads the world.
- Midi-QOL roll cards no longer raise "Receiver must be an instance of class ChatMessage5e" errors on render with dnd5e 6, and hidden socket content on those cards stays hidden from players.

## 2.0.7

### Added
- Added a per-slot configuration that allows a gem to be extracted regardless of whether the global Delete Gem On Removal setting is enabled, giving finer control over socket behavior.
- Added a macro that lets you extract a gem from the selected slot regardless of whether destroy-on-removal is enabled, which works well for item interactions, vendors, or roleplay-driven gem recovery.
- Updated the remove and extract gem actions with distinct icons so each behavior is easier to identify at a glance.
- Reworked the +Details extra damage system so you can select multiple damage types or use the host item's damage type. During the roll, this lets you choose which extra damage type that gem applies.
- Added four damage roll layout options in module settings to make the extra damage granted by gems clearer during rolls.
- Added native `sc-more-activities` integration that registers socket slotting and socket extraction activities directly from `sc-simple-sockets` when both modules are active.
- Added dedicated SC More Activities activity sheets, picker dialogs, templates, and slot operation flows for adding slots, removing empty slots, and extracting gems from filled slots.
- Added slot activity configuration options for tint, description, custom cursor image, slot condition, target condition, hidden state, delete-on-removal override, and ignore-max-sockets behavior.
- Added new socket API helpers for permission checks, slot add/remove workflows, removing slots with contents, and updating slot configuration for automations and integrations.
- Added a formula mode for gem extra damage entries so a gem can use dynamic roll formulas instead of only manual number/die/bonus values.
- Added a debug setting to make troubleshooting easier.
- Added automated tests to support module development and make the system more cohesive and robust.

### Changed
- SC More Activities support now stays scoped to this module instead of relying on external activity definitions, keeping socket-specific behavior and UI inside `sc-simple-sockets`.
- Selection prompts can now use custom cursor images, with oversized assets rasterized down for more reliable cursor rendering.
- Extra damage rows now use a more stable layout in both the default and Tidy sheets, including an inline formula tooltip and better spacing between the formula toggle and manual fields.

### Fixed
- Improved Tidy sheet integration with better layout behavior and badges for activities and active effects.
- Improved the rendering flow for better performance and more stable refresh behavior.
- Improved socket mutation permission and world socket limit handling so integrations can explicitly bypass the global cap or suppress duplicate warnings when appropriate.
- Fixed gem extra damage persistence so custom formulas are stored, normalized, and validated correctly before they are injected into host damage rolls.
- Fixed the extra damage editor layout when formula mode is toggled, preventing overlapping labels and tightening the Number/Formula columns for a cleaner row.
- Added regression coverage for formula-based gem damage entries and explicit world-limit socket additions.
- Resolved several smaller bugs across the module.
