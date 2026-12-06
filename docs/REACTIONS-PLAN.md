# Reactions that change rolls: plan

Status: design only. Nothing here is built yet, except the reaction window itself (it lists reactions and plays them).

## 1. What we need to know first

Run `tools/scan-reactions.js` as a GM macro in your world. It lists every reaction in every compendium you have
installed (official books, Grim Hollow, Heliana's, Kobold Press) and in the world, and downloads
`action-initiative-reactions.json`. That file is the real catalogue. The lists below are from memory of the
official rules and are only a starting taxonomy. I cannot read the Grim Hollow, Heliana's or Kobold Press books
directly, so their reactions will come from your scan.

## 2. Kinds of reaction, by what they do to the attack

| Kind | When it happens | What it does | Examples (official) |
|---|---|---|---|
| **Roll modifier** | After the attack roll, before hit or miss | Adds or subtracts from the total | Cutting Words (Bard), Silvery Barbs (reroll), Lucky (reroll), Portent (replace) |
| **AC boost** | After the roll, before hit or miss | Raises AC until the end of the turn | Shield, Defensive Duelist (Rogue), Parry (monsters), Deflect Attacks |
| **Impose disadvantage** | Before the roll | Attack gets disadvantage | Protection fighting style, Sentinel |
| **Damage reduction** | After damage is rolled, before it is applied | Reduces or halves the damage | Uncanny Dodge, Deflect Missiles, Stone's Endurance, Fire Shield style effects |
| **Damage resistance** | After damage is rolled | Gives resistance to that damage | Absorb Elements, Fiendish Resilience (some) |
| **Counter** | After a spell is cast or an action is used | Cancels it | Counterspell, Dispel-type reactions |
| **Counter-attack** | After being hit | Deals damage back | Hellish Rebuke, Armor of Agathys (passive), Fire Shield style |
| **Bonus attack** | When something happens near the creature | Makes an attack | Opportunity Attack, Sentinel, Riposte (Battle Master), Protection |
| **Movement** | After a trigger | Moves the creature | Step of the Wind-style reactions, Misty Step variants, Feather Fall |
| **Save booster** | Before or after a save | Adds to or rerolls a save | Bardic Inspiration (not a reaction), Legendary Resistance (not a reaction) |

Some reactions need two parts (Hellish Rebuke: trigger on being damaged, then deals damage). The design below treats
each part as a separate "step".

## 3. Where the module can hook in

The turn flow has these moments. A reaction may change the outcome at any of them:

1. **Before the attack roll** is made: disadvantage, redirecting the attack.
2. **After the attack roll, before hit or miss**: modify the total, add AC, reroll.
3. **After hit or miss, before damage**: counter the attack.
4. **After damage is rolled, before it is applied**: reduce, halve, resistance.
5. **After damage is applied**: counter-attack, healing, movement.

Today the reaction window opens at moment 2 and plays the reaction as an ordinary action. It does not yet change the
roll. The plan is to let a reaction declare which moment it uses and what it changes.

## 4. How a creature's reaction tells the module what to do

Proposed: a small "Reaction rules" form on each item (a button in the item's sheet header, stored in the item's
flags). Nothing in dnd5e's own settings is touched.

Fields:

| Field | Meaning | Example |
|---|---|---|
| **Moment** | When it may be used (see section 3) | After the attack roll |
| **Who it protects** | Self, an ally within range, any creature in range | An ally within 60 ft |
| **Effect** | What it changes | Subtract from the attack |
| **Amount** | Number or dice formula, may use `@abilities.cha.mod` | `1d6` or `@classes.bard.levels` |
| **Duration** | Just this attack, or until the end of the turn | Until the end of the turn |
| **Cost** | Uses a reaction, a resource, a spell slot | Spell slot level 1 |
| **Condition** | When it shows up in the window | Only if the attack would hit |

Effects offered: add to AC, subtract from the attack roll, impose disadvantage, reduce damage by an amount, halve damage,
grant resistance to the damage type, cancel the action, reroll the roll (keep the better or the worse), make a free
attack, deal damage to the attacker, move the creature.

For simple cases the module can fill the form in itself by recognising the item's name and text (Shield, Cutting
Words, Absorb Elements, Uncanny Dodge, Hellish Rebuke and so on). The GM can override it on the item.

## 5. For items with custom reactions (homebrew)

- The same "Reaction rules" form is the way to program a custom item: pick the moment, the effect and the amount.
- An advanced box allows a short script for effects the form can't express. It would receive the attack roll, the
  attacker, the target and the damage, and may return changes.
- Items from a book you own come with rules recognised from the scan results. Anything the scan can't classify is
  listed for you to set up once.

## 6. Order of work (proposal)

1. Run the scan and send me the file. I turn it into the real catalogue (by kind and by source).
2. Build the **AC boost** and **roll modifier** kinds first. They cover Shield, Cutting Words, Silvery Barbs, Lucky
   and most "+X to AC" reactions in the books.
3. Add **damage reduction** and **resistance** (Uncanny Dodge, Absorb Elements, Deflect Missiles).
4. Add **counter**, **counter-attack** and **movement**.
5. Add the "Reaction rules" form for homebrew items, with built-in recognition of common names.

## 7. Questions for the table

- Who decides when a reaction applies if the rules are ambiguous: the player choosing, or the GM approving?
- Should a reaction that changes a roll show a "before / after" line on the card? (Suggested: yes.)
- Should a creature get only one reaction per round (the rules), tracked automatically? (Suggested: yes, with a GM override.)
