# Features

Each file here is one self-contained feature. The main script (`../action-initiative.js`) never
depends on them: it only announces what it is doing through hooks, and a feature listens.

| File | What it does | Switch |
|---|---|---|
| `cover.js` | Works out cover (half +2 AC, three-quarters +5, total = can't be targeted) from walls and creatures in the way, or from Levels Auto Cover when its answer is clear. Used by Change Target and Auto-resolve. | World setting **Apply cover to attacks**, or remove the file from `esmodules`. |
| `autoresolve.js` | On the creature's turn: reaction window, hit or miss against AC, damage applied with resistances, effects applied, and forced saves resolved. GM gets Undo / Apply on the card. | World setting **Auto-resolve attacks and saves**, or remove the file from `esmodules`. Switches itself off while Midi QOL is active. |
| `retarget.js` | On the creature's turn, a stored attack can be aimed at another creature within reach, for -2. | World setting **Allow Changing Targets (-2)**, or remove the file from `esmodules` in `module.json`. |

## Hooks the main script offers

| Hook | When | What a feature can do |
|---|---|---|
| `actionInitiative.deferAttack` `(entry, { activity, combatant })` | An attack is stored at declaration | Add its own data to `entry`. |
| `actionInitiative.turnPromptFields` `({ combatant, entries, extras })` | The turn prompt is built | Push `{ key, html, read(form) }` onto `extras` to add a field. |
| `actionInitiative.preDeferredAttack` `(ctx)` | Just before a stored attack is rolled | Change `ctx.rollConfig`, or add text to `ctx.notes` (shown on the card). |

## If something goes wrong with a feature

1. Turn its setting off. If the problem goes away, it was that feature.
2. If the module won't load at all, remove the feature's file from `esmodules` in `module.json`.
   A feature file that fails to load does not stop the main script from loading.
3. Console lines from a feature start with `action-initiative |` and name the feature.

## Adding a feature

Create a new file here, give it its own setting, listen to the hooks above, and add it to
`esmodules` in `module.json`.

## turnrules.js: start-of-turn and end-of-turn effect rules
A "Turn rule" section on every Active Effect sheet: repeat saves, damage each turn, save-or-lose-the-turn, a d4 roll,
a condition until the next turn, creatures grappling the owner. Start rules run before the creature's prompt, end rules
when the turn moves on. See docs/TURN-SAVES-CATALOGUE.md for the patterns it covers.
