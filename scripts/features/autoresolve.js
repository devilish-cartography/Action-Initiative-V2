/*
 * Feature: Auto-resolve (replaces what Midi QOL did for this module)
 *
 * On a creature's turn, after its stored attack is rolled, this feature:
 *   1. opens a reaction window (default 6 seconds, like a round of combat) for every player-owned creature in the combat;
 *   2. compares the attack roll to each target's Armor Class (hit, critical, miss, fumble);
 *   3. rolls the damage and applies it to the creatures that were hit, with resistances, immunities and
 *      vulnerabilities counted, and applies the action's effects (poisoned, frightened, ...);
 *   4. writes the result into the action's chat card, with Undo / Apply buttons for the GM.
 * Forced saves (a dragon's breath, a spell with a saving throw) work the same way: every target rolls,
 * failures take full damage and successes take half or none, as the action says.
 *
 * This file is self-contained. It uses the main script's `ActionInitiativeAPI`:
 *   api.afterAttack   functions run after a stored attack is rolled
 *   api.handleSave    called for a forced-save entry; return true when this feature resolved it
 *   api.socketFns     functions other users' clients can call
 *
 * To switch it off: untick "Auto-resolve attacks and saves" in the module settings, or remove this file
 * from "esmodules" in module.json. It switches itself off while Midi QOL is active.
 */

const MODULE_ID = 'action-initiative';
const api = globalThis.ActionInitiativeAPI;
const LOG = '| auto-resolve |';

Hooks.once('init', () => {
    game.settings.register(MODULE_ID, 'enableAutoResolve', {
        name: 'Auto-resolve attacks and saves',
        hint: 'On a creature\'s turn: compare the attack to Armor Class, roll damage, apply it to the targets (resistances counted), and apply effects. The GM gets Undo / Apply buttons on the card. Turns itself off while Midi QOL is active.',
        scope: 'world',
        config: true,
        type: Boolean,
        default: true
    });
    game.settings.register(MODULE_ID, 'reactionSeconds', {
        name: 'Reaction window (seconds)',
        hint: 'Before damage is applied, every player with a creature in the combat can pick a reaction for this many seconds. Set to 0 to turn the window off.',
        scope: 'world',
        config: true,
        type: Number,
        default: 6
    });
});

const enabled = () => game.settings.get(MODULE_ID, 'enableAutoResolve') && !api.midiActive?.();

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

// Run a function that needs GM permissions (changing another creature's HP or effects).
async function callGM(name, ...args) {
    if (game.user.isGM) return api.socketFns[name](...args);
    try {
        return await api.socket.executeAsGM(name, ...args);
    } catch (err) {
        console.warn(`${MODULE_ID} ${LOG} no GM was available for ${name}`, err);
        ui.notifications.warn('Action Initiative V2: a GM must be connected to apply damage and effects.');
        return null;
    }
}

const hpSnapshot = actor => {
    const hp = actor.system.attributes.hp;
    return { value: hp.value, temp: hp.temp ?? 0 };
};

// Damage rolls -> the plain descriptions dnd5e's damage calculation understands.
const describeDamage = rolls => rolls.map(r => ({
    value: Math.max(0, r.total),
    type: r.options?.type,
    properties: [...(r.options?.properties ?? [])]
}));

async function rollDamageSet(activity, critical) {
    const rolls = await activity.rollDamage({ isCritical: critical }, { configure: false }, { create: false });
    return rolls?.length ? rolls : null;
}

function tokensFor(entry) {
    const targeted = [...game.user.targets];
    if (targeted.length) return targeted;
    return (entry.originalTargets ?? entry.targets ?? []).map(uuid => fromUuidSync(uuid)?.object).filter(Boolean);
}

const armorClass = token => token.actor?.system?.attributes?.ac?.value;

// Cover between the attacker and a target: { bonus (extra AC), label, total (can't be hit) }.
function coverFor(attackerToken, token) {
    const measure = api.cover;
    if (!measure?.enabled() || !attackerToken) return { bonus: 0, label: '', total: false };
    const cover = measure.measure(attackerToken, token);
    if (cover.level === 3) return { bonus: 0, label: cover.label, total: true };
    return { bonus: measure.extraBonus(token, cover) || 0, label: cover.label, total: false };
}

function attackResult(roll, token, cover = { bonus: 0, total: false }) {
    const ac = armorClass(token);
    if (cover.total) return 'miss'; // total cover: the creature can't be hit
    if (roll.isCritical) return 'crit';
    if (roll.isFumble) return 'fumble';
    return Number.isFinite(ac) && roll.total >= ac + cover.bonus ? 'hit' : 'miss';
}

/* ------------------------------------------------------------------ */
/*  GM-side actions (called through callGM)                            */
/* ------------------------------------------------------------------ */

api.socketFns.arApplyDamage = async (tokenUuid, damages, multiplier) => {
    const actor = fromUuidSync(tokenUuid)?.actor;
    if (!actor) return null;
    const before = hpSnapshot(actor);
    const parts = () => damages.map(d => ({ ...d, properties: new Set(d.properties ?? []) }));

    // Did the target's traits change the damage? Immune to every part = "immune"; resistant to (or immune to some
    // of) the parts = "resist". The card colours the attack from this.
    let mitigation = null;
    try {
        const calc = actor.calculateDamage(parts(), { multiplier });
        if (calc) {
            const dealt = [...calc].filter(d => (d.value ?? 0) > 0 || d.active?.immunity || d.active?.resistance);
            const immune = dealt.filter(d => d.active?.immunity).length;
            const resist = dealt.filter(d => d.active?.resistance).length;
            if (dealt.length && immune === dealt.length) mitigation = 'immune';
            else if (immune || resist) mitigation = 'resist';
        }
    } catch (err) {
        console.warn(`${MODULE_ID} ${LOG} could not check resistances`, err);
    }

    await actor.applyDamage(parts(), { multiplier });
    const after = hpSnapshot(actor);
    return { before, after, amount: (before.value + before.temp) - (after.value + after.temp), mitigation };
};

api.socketFns.arRestore = async (tokenUuid, before) => {
    const actor = fromUuidSync(tokenUuid)?.actor;
    if (!actor) return false;
    await actor.update({ 'system.attributes.hp.value': before.value, 'system.attributes.hp.temp': before.temp });
    return true;
};

// Apply an action's effects to one target. "saved" targets only receive effects marked to apply even on a save.
api.socketFns.arApplyEffects = async (tokenUuid, activityUuid, saved = false) => {
    const actor = fromUuidSync(tokenUuid)?.actor;
    const activity = await fromUuid(activityUuid);
    if (!actor || !activity) return [];
    const names = [];
    for (const applied of activity.applicableEffects ?? []) {
        if (saved && !applied.onSave) continue;
        const effect = applied.effect;
        if (!effect) continue;
        try {
            const changes = activity.getAppliedEffectChanges?.(effect, { target: actor }) ?? {};
            const data = foundry.utils.mergeObject({
                ...effect.toObject(),
                disabled: false,
                transfer: false,
                _stats: { duplicateSource: effect.uuid }
            }, changes);
            data.system ??= {};
            foundry.utils.setProperty(data, 'system.origin.activity', activity.uuid);
            try {
                data.system.changes = await ActiveEffect.implementation.forApplication(data.system.changes, activity, actor);
            } catch { /* keep the changes as they are */ }
            const existing = actor.effects.find(e => e._stats?.duplicateSource === effect.uuid);
            if (existing) await existing.update({ disabled: false, ...changes });
            else await ActiveEffect.implementation.create(data, { parent: actor });
            names.push(effect.name);
        } catch (err) {
            console.warn(`${MODULE_ID} ${LOG} could not apply ${effect.name} to ${actor.name}`, err);
        }
    }
    return names;
};

/* ------------------------------------------------------------------ */
/*  The reaction window                                                */
/* ------------------------------------------------------------------ */

const openWindows = new Map();   // windowId -> { dialog } (on each client; the dialog changes between the two steps)
const waiting = new Map();       // windowId -> { chosen, timer, finish } (on the resolving client)

// Reactions a creature could use right now (actions marked Reaction, and features usable as one).
function reactionsOf(combatant) {
    const found = [];
    const actor = combatant.actor;
    for (const item of actor?.items ?? []) {
        const activities = item.system?.activities;
        if (!activities) continue;
        for (const activity of Array.from(activities.values?.() ?? activities)) {
            if (activity.activation?.type !== 'reaction') continue;
            const uses = item.system.uses;
            if (uses?.max && Number(uses.value) <= 0) continue; // used up
            found.push({
                key: `${combatant.id}|${activity.uuid}`,
                label: `${combatant.name}: ${item.name}${activities.size > 1 ? ` (${activity.name})` : ''}`,
                who: combatant.name,
                what: `${item.name}${activities.size > 1 ? ` (${activity.name})` : ''}`,
                icon: 'fa-solid fa-bolt',
                activity
            });
        }
    }
    return found;
}

// Player-owned creatures, other than the one acting, that could react.
function reactingCombatants(exceptId, user = null) {
    return (game.combat?.combatants ?? []).filter(c => {
        if (c.id === exceptId || !c.actor) return false;
        if (user) return !user.isGM && c.actor.testUserPermission(user, 'OWNER');
        return game.users.some(u => !u.isGM && c.actor.testUserPermission(u, 'OWNER'));
    });
}

// Runs on every client: show this player's creatures' reactions.
// Step 1 is a small question ("Use a reaction?"). Only if the player says yes does step 2 open, listing the
// reactions in a narrow box, grouped by creature. One countdown runs across both steps.
const esc = text => foundry.utils.escapeHTML(String(text ?? ''));

api.socketFns.arOpenReactions = async ({ windowId, resolverId, text, seconds, exceptId }) => {
    if (game.user.isGM) return;
    const options = reactingCombatants(exceptId, game.user).flatMap(c => reactionsOf(c));
    if (!options.length) return;

    const holder = { dialog: null };
    openWindows.set(windowId, holder);
    const end = Date.now() + seconds * 1000;

    const useReaction = async option => {
        await api.socket.executeAsUser('arReactionChosen', resolverId, windowId);
        await api.socket.executeForEveryone('arCloseReactions', windowId);
        try {
            await option.activity.use({}, {}, {});
        } finally {
            await api.socket.executeAsUser('arReactionDone', resolverId, windowId);
        }
    };

    // Step 2: the list.
    const openList = async () => {
        const groups = new Map();
        for (const o of options) {
            if (!groups.has(o.who)) groups.set(o.who, []);
            groups.get(o.who).push(o);
        }
        const css = 'flex:1 1 45%;white-space:normal;line-height:1.2;padding:6px 8px;';
        const body = [...groups].map(([who, list]) => `
            <div style="font-size:12px;text-transform:uppercase;letter-spacing:.06em;opacity:.7;margin:10px 0 4px">${esc(who)}</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px">${list.map(o =>
                `<button type="button" data-ai-reaction="${esc(o.key)}" style="${css}"><i class="${o.icon}"></i> ${esc(o.what)}</button>`).join('')}</div>`).join('');
        const dialog = new foundry.applications.api.DialogV2({
            window: { title: 'Choose a reaction' },
            position: { width: 420 },
            content: `<p class="${MODULE_ID}-countdown"></p>${body}`,
            buttons: [{ action: 'none', label: 'Never mind, no reaction', default: true }],
            submit: async () => {}
        });
        holder.dialog = dialog;
        await dialog.render({ force: true });
        dialog.element?.querySelectorAll('[data-ai-reaction]').forEach(button => {
            button.addEventListener('click', async event => {
                event.preventDefault();
                const option = options.find(o => o.key === button.dataset.aiReaction);
                if (option) await useReaction(option);
            });
        });
    };

    // Step 1: the question.
    const first = new foundry.applications.api.DialogV2({
        window: { title: 'Reaction?' },
        position: { width: 360 },
        content: `<p>${text}</p><p>Use a reaction?</p><p class="${MODULE_ID}-countdown"></p>`,
        buttons: [
            { action: 'show', label: 'Yes, show reactions' },
            { action: 'none', label: 'No', default: true }
        ],
        submit: async result => {
            if (result === 'show') await openList();
        }
    });
    holder.dialog = first;
    await first.render({ force: true });

    const tick = setInterval(() => {
        const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
        const dialog = holder.dialog;
        const el = dialog?.element?.querySelector(`.${MODULE_ID}-countdown`);
        if (el) el.textContent = `Closes in ${left}s`;
        if (left <= 0 || !openWindows.has(windowId)) {
            clearInterval(tick);
            openWindows.delete(windowId);
            if (dialog?.element) dialog.close();
        }
    }, 250);
};

api.socketFns.arCloseReactions = async windowId => {
    const holder = openWindows.get(windowId);
    openWindows.delete(windowId);
    if (holder?.dialog?.element) await holder.dialog.close();
};

api.socketFns.arReactionChosen = async windowId => {
    const state = waiting.get(windowId);
    if (!state) return;
    state.chosen = true;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => state.finish(), 180000); // safety net: don't wait forever for a reaction to finish
};

api.socketFns.arReactionDone = async windowId => {
    const state = waiting.get(windowId);
    if (!state) return;
    clearTimeout(state.timer);
    state.finish();
};

// Open the window for everyone and wait until it closes (or the chosen reaction has played out).
async function reactionWindow(text, exceptId) {
    const seconds = Number(game.settings.get(MODULE_ID, 'reactionSeconds'));
    if (!(seconds > 0)) return;
    const someone = reactingCombatants(exceptId).some(c => reactionsOf(c).length);
    if (!someone) return;

    const windowId = foundry.utils.randomID();
    const state = { chosen: false, timer: null, finish: null };
    waiting.set(windowId, state);
    await api.socket.executeForEveryone('arOpenReactions', { windowId, resolverId: game.user.id, text, seconds, exceptId });
    await new Promise(resolve => {
        state.finish = resolve;
        state.timer = setTimeout(() => {
            if (!state.chosen) {
                api.socket.executeForEveryone('arCloseReactions', windowId);
                resolve();
            }
        }, seconds * 1000 + 800);
    });
    waiting.delete(windowId);
}

/* ------------------------------------------------------------------ */
/*  Attacks                                                            */
/* ------------------------------------------------------------------ */

api.afterAttack.push(async ctx => {
    if (!enabled() || !ctx.cardId) return;
    const { roll, activity, combatant, entry } = ctx;
    const tokens = tokensFor(entry);
    if (!tokens.length) return; // nobody to resolve against: the card keeps its manual Damage button

    // Reactions first, so something like Shield can still change a hit into a miss.
    const attackerToken = combatant.token?.object ?? null;
    const covers = new Map(tokens.map(t => [t, coverFor(attackerToken, t)]));
    const acText = t => `AC ${(armorClass(t) ?? 0) + covers.get(t).bonus}${covers.get(t).label ? `, ${covers.get(t).label}` : ''}`;
    const targetText = tokens.map(t => `${t.name} (${acText(t)})`).join(', ');
    await reactionWindow(`<strong>${combatant.name}</strong> attacks ${targetText} and rolled <strong>${roll.total}</strong>.`, combatant.id);

    const rows = tokens.map(t => ({
        uuid: t.document.uuid, name: t.name, ac: armorClass(t) == null ? null : armorClass(t) + covers.get(t).bonus,
        cover: covers.get(t).label || null, result: attackResult(roll, t, covers.get(t)),
        damage: null, applied: null, effects: []
    }));
    const hit = rows.filter(r => r.result === 'hit' || r.result === 'crit');
    await resolveDamage(activity, hit, ctx.cardId, { crit: rows.some(r => r.result === 'crit') });
    await writeResolution(ctx.cardId, { kind: 'attack', rows });
});

/* ------------------------------------------------------------------ */
/*  Forced saves                                                       */
/* ------------------------------------------------------------------ */

api.handleSave = async (combatant, entry) => {
    if (!enabled()) return false;
    const activity = fromUuidSync(entry.activityUuid);
    if (!activity) return false;
    const uuids = entry.targets?.length ? entry.targets : [...game.user.targets].map(t => t.document.uuid);
    if (!uuids.length) return false; // the default handler tells the player nobody was targeted

    const dc = activity.save?.dc?.value ?? null;
    const ability = activity.save?.ability?.first?.() ?? activity.ability ?? null;
    const base = {
        activityUuid: entry.activityUuid, cardId: entry.messageId, ability, dc,
        attacker: combatant.name, action: activity.item.name
    };

    // Every target rolls its own save (the owner's client, or a GM's for creatures no player owns).
    const outcomes = await Promise.all(uuids.map(async tokenUuid => {
        const tokenDoc = fromUuidSync(tokenUuid);
        const actor = tokenDoc?.actor;
        if (!actor) return null;
        const owners = game.users.filter(u => u.active && !u.isGM && actor.testUserPermission(u, 'OWNER'));
        const recipient = owners[0] ?? game.users.find(u => u.active && u.isGM);
        const payload = { ...base, tokenUuid };
        let result = null;
        try {
            result = recipient?.id === game.user.id
                ? await api.promptSave(payload)
                : await api.socket.executeAsUser('promptSave', recipient.id, payload);
        } catch (err) {
            console.warn(`${MODULE_ID} ${LOG} the save for ${tokenDoc.name} failed`, err);
        }
        return { tokenDoc, result };
    }));

    const rows = outcomes.filter(o => o?.result).map(({ tokenDoc, result }) => ({
        uuid: tokenDoc.uuid, name: tokenDoc.name, ac: null,
        result: result.success === false ? 'failed' : result.success ? 'saved' : 'rolled',
        save: { total: result.total, dc },
        damage: null, applied: null, effects: []
    }));
    if (!rows.length) return true;

    await reactionWindow(`<strong>${combatant.name}</strong> uses <strong>${activity.item.name}</strong>. The saving throws have been rolled.`, combatant.id);

    const onSave = activity.damage?.onSave ?? 'half';
    const multiplierOf = row => row.result === 'saved' ? (onSave === 'half' ? 0.5 : 0) : 1;
    await resolveDamage(activity, rows, entry.messageId, { crit: false, multiplierOf, onlyIfMultiplier: true });
    await writeResolution(entry.messageId, { kind: 'save', rows, dc });
    return true;
};

/* ------------------------------------------------------------------ */
/*  Damage and effects (shared)                                        */
/* ------------------------------------------------------------------ */

// Roll the damage once (twice if some targets were critical hits), apply it and the effects, fill in the rows.
async function resolveDamage(activity, rows, cardId, { crit = false, multiplierOf = null, onlyIfMultiplier = false } = {}) {
    if (!rows.length) return;
    const wants = row => (multiplierOf ? multiplierOf(row) : 1);
    const normalRows = rows.filter(r => r.result !== 'crit' && wants(r) > 0);
    const critRows = rows.filter(r => r.result === 'crit' && wants(r) > 0);

    let normalRolls = null, critRolls = null;
    if (normalRows.length) normalRolls = await rollDamageSet(activity, false);
    if (critRows.length) critRolls = await rollDamageSet(activity, true);

    const apply = async (list, rolls) => {
        if (!rolls) return;
        const damages = describeDamage(rolls);
        const total = rolls.reduce((sum, r) => sum + r.total, 0);
        for (const row of list) {
            const multiplier = wants(row);
            row.damage = { parts: damages, multiplier, rolled: total };
            row.applied = await callGM('arApplyDamage', row.uuid, damages, multiplier);
            row.mitigation = row.applied?.mitigation ?? null; // kept after Undo, so the card colour stays
        }
    };
    await apply(normalRows, normalRolls);
    await apply(critRows, critRolls);

    // Effects: attacks apply them on a hit; saves on a failure (and on a success if the effect says so).
    for (const row of rows) {
        const saved = row.result === 'saved';
        row.effects = await callGM('arApplyEffects', row.uuid, activity.uuid, saved) ?? [];
    }

    const shown = normalRolls ?? critRolls;
    if (shown && cardId) {
        await api.setCardFlag(cardId, 'damage', {
            total: shown.reduce((sum, r) => sum + r.total, 0),
            formula: shown.map(r => r.formula).join(' + '),
            types: shown.map(r => r.options?.type).filter(Boolean),
            parts: shown.map(r => ({ type: [].concat([...(r.options?.types ?? [])].length ? [...r.options.types] : (r.options?.type ?? [])).join('/'), total: r.total, formula: r.formula })),
            crit: shown === critRolls
        });
    }
}

async function writeResolution(cardId, resolution) {
    if (cardId) await api.setCardFlag(cardId, 'resolution', resolution);
}

/* ------------------------------------------------------------------ */
/*  The result in the chat card, with Undo / Apply for the GM          */
/* ------------------------------------------------------------------ */

const LABELS = { crit: 'Critical hit', hit: 'Hit', miss: 'Miss', fumble: 'Fumble (miss)', saved: 'Saved', failed: 'Failed the save', rolled: 'Rolled' };

function drawResolution(message, html) {
    const r = message.flags?.[MODULE_ID]?.resolution;
    if (!r?.rows?.length) return;
    const el = html instanceof HTMLElement ? html : html?.[0];
    if (!el || el.querySelector(`.${MODULE_ID}-resolution`)) return;

    const block = document.createElement('div');
    block.className = `${MODULE_ID}-resolution`;
    block.style.cssText = 'padding:4px 6px;';

    r.rows.forEach((row, index) => {
        const line = document.createElement('div');
        line.style.cssText = 'margin:2px 0;';
        const detail = r.kind === 'save'
            ? `save ${row.save?.total ?? '?'} vs DC ${row.save?.dc ?? '?'}`
            : (row.cover ? row.cover.replace(/,?\s*\+\d+ AC/, '') : ''); // the target's AC is never shown on the card
        let text = `<strong>${row.name}</strong>${detail ? ` (${detail})` : ''}: ${LABELS[row.result] ?? row.result}`;
        if (row.damage) {
            if (row.applied) text += `, took <strong>${row.applied.amount}</strong> damage`;
            else text += `, <em>${row.damage.rolled} damage rolled, not applied</em>`;
        }
        if (row.mitigation === 'immune') text += ', <em>immune</em>';
        else if (row.mitigation === 'resist') text += ', <em>resisted</em>';
        if (row.effects?.length) text += `, <em>${row.effects.join(', ')}</em>`;
        line.innerHTML = text;

        if (game.user.isGM && row.damage) {
            const button = document.createElement('button');
            button.type = 'button';
            button.style.cssText = 'width:auto;margin-left:6px;line-height:1.2;padding:0 6px;';
            button.textContent = row.applied ? 'Undo' : 'Apply';
            button.addEventListener('click', async event => {
                event.preventDefault();
                event.stopPropagation();
                button.disabled = true;
                const next = foundry.utils.deepClone(r);
                const target = next.rows[index];
                if (row.applied) {
                    await callGM('arRestore', row.uuid, row.applied.before);
                    target.applied = null;
                } else {
                    target.applied = await callGM('arApplyDamage', row.uuid, row.damage.parts, row.damage.multiplier);
                }
                await message.setFlag(MODULE_ID, 'resolution', next);
            });
            line.append(button);
        }
        block.append(line);
    });

    (el.querySelector('.message-content') ?? el).append(block);
}

Hooks.on('renderChatMessageHTML', (message, html) => drawResolution(message, html));
Hooks.on('dnd5e.renderChatMessage', (message, html) => drawResolution(message, html));
