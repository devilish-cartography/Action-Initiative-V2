/*
 * Feature: Start-of-turn and end-of-turn effect rules
 *
 * Some effects do something at the start or end of the affected creature's turn: "repeat the saving throw at the end
 * of each of its turns, ending the effect on a success", "takes 2d4 poison damage at the start of each of its turns",
 * "must succeed on a DC 15 Constitution save or can't act". This feature runs those, in order, as part of the turn.
 *
 * How to use it: open an Active Effect on a creature (from its sheet, or from the item that applies it). A "Turn rule"
 * section at the bottom of the effect's sheet lets you pick when it happens and what it does. Nothing else is needed.
 *
 *   Start of turn: runs before the creature's prompt and its declared actions. Losing the turn cancels them.
 *   End of turn:   runs when the GM moves the turn on, after every extra attack the creature made.
 *
 * What a rule can do (all optional, combine as needed):
 *   - make the creature roll a saving throw (ability and DC); on a success end the effect, deal some damage, or give
 *     a note about the 24 hour immunity; on a failure deal damage or make it lose the turn
 *   - deal damage every turn (when there is no save)
 *   - roll a die (a d4 "tripping" roll): lose the turn on some numbers, end the effect on others
 *   - apply a condition (stunned) until the start of its next turn
 *   - do all of this to the creatures that are grappling the effect's owner instead (Cactus Skin)
 *
 * The rule is stored on the effect, in flags.action-initiative.turnRule. To switch the feature off, remove this file
 * from "esmodules" in module.json. Console lines start with `action-initiative | turn rules`.
 */

const MODULE_ID = 'action-initiative';
const api = globalThis.ActionInitiativeAPI;
const LOG = '| turn rules |';
const ruleOf = effect => effect.flags?.[MODULE_ID]?.turnRule;
const isActive = effect => !effect.disabled && ruleOf(effect)?.when;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const activeGM = () => game.users.find(u => u.active && u.isGM);

function numbers(text) {
    return String(text ?? '').split(/[\s,]+/).map(Number).filter(Number.isFinite);
}

async function say(tokenDoc, html) {
    await ChatMessage.create({
        speaker: ChatMessage.getSpeaker({ token: tokenDoc, actor: tokenDoc?.actor }),
        content: html
    });
}

async function dealDamage(tokenDoc, formula, type) {
    const actor = tokenDoc.actor;
    const roll = await new Roll(String(formula), actor.getRollData()).evaluate();
    const hp = actor.system.attributes.hp;
    const before = hp.value + (hp.temp ?? 0);
    await actor.applyDamage([{ value: Math.max(0, roll.total), type: type || undefined, properties: new Set() }], {});
    const after = actor.system.attributes.hp.value + (actor.system.attributes.hp.temp ?? 0);
    return { rolled: roll.total, taken: before - after, type: type || '' };
}

// Ask the creature's owner (or the GM) to roll the save. Returns { total, success } or null.
async function rollSave(tokenDoc, effect, rule) {
    const actor = tokenDoc.actor;
    const owners = game.users.filter(u => u.active && !u.isGM && actor.testUserPermission(u, 'OWNER'));
    const recipient = owners[0] ?? activeGM();
    const payload = {
        tokenUuid: tokenDoc.uuid, ability: rule.save.ability, dc: Number(rule.save.dc) || null,
        attacker: 'An ongoing effect', action: effect.name, activityUuid: null, cardId: null
    };
    try {
        return recipient.id === game.user.id
            ? await api.promptSave(payload)
            : await api.socket.executeAsUser('promptSave', recipient.id, payload);
    } catch (err) {
        console.warn(`${MODULE_ID} ${LOG} the save for ${tokenDoc.name} failed`, err);
        return null;
    }
}

/* ------------------------------------------------------------------ */
/*  Running one rule on one creature                                   */
/* ------------------------------------------------------------------ */

// Returns { lost: true } when the creature loses its turn.
async function applyRule(tokenDoc, effect, rule, { releaseGrapple = false } = {}) {
    const actor = tokenDoc.actor;
    const parts = [];
    let lost = false, ended = false;
    const abilityLabel = a => CONFIG.DND5E.abilities[a]?.label ?? a;

    // A die roll instead of a save (the "tripping" d4).
    if (rule.die?.formula) {
        const roll = await new Roll(String(rule.die.formula)).evaluate();
        parts.push(`rolled <strong>${roll.total}</strong> (${rule.die.formula})`);
        if (numbers(rule.die.lose).includes(roll.total)) { lost = true; parts.push('loses the turn'); }
        if (numbers(rule.die.end).includes(roll.total)) { ended = true; parts.push('the effect ends'); }
    }

    const damage = async (formula, type) => {
        if (!formula) return;
        const d = await dealDamage(tokenDoc, formula, type);
        parts.push(`takes <strong>${d.taken}</strong>${d.type ? ` ${d.type}` : ''} damage`);
    };

    if (rule.save?.ability) {
        const result = await rollSave(tokenDoc, effect, rule);
        if (!result) {
            parts.push(`${abilityLabel(rule.save.ability)} save skipped`);
        } else {
            const success = result.success ?? false;
            parts.push(`${abilityLabel(rule.save.ability)} save <strong>${result.total}</strong>${rule.save.dc ? ` vs DC ${rule.save.dc}` : ''}: ${success ? 'success' : 'failure'}`);
            if (success) {
                await damage(rule.successDamage, rule.damage?.type);
                if (rule.onSuccess === 'end') { ended = true; parts.push('the effect ends'); }
                if (Number(rule.immuneHours) > 0) {
                    parts.push(`immune to it for ${rule.immuneHours} hours`);
                    try {
                        await actor.createEmbeddedDocuments('ActiveEffect', [{
                            name: `Immune: ${effect.name}`, img: effect.img, origin: effect.uuid,
                            duration: { seconds: Number(rule.immuneHours) * 3600 }, disabled: false,
                            description: `Passed the saving throw against ${effect.name}: immune for ${rule.immuneHours} hours.`
                        }]);
                    } catch (err) { console.warn(`${MODULE_ID} ${LOG} could not note the immunity`, err); }
                }
            } else {
                await damage(rule.damage?.formula, rule.damage?.type);
                if (rule.onFail === 'lose') { lost = true; parts.push('loses the turn'); }
                if (releaseGrapple) { await releaseGrapples(actor, effect); parts.push('is released from the grapple'); }
            }
        }
    } else {
        await damage(rule.damage?.formula, rule.damage?.type); // no save: every turn
    }

    if (rule.status) {
        try {
            await actor.toggleStatusEffect(rule.status, { active: true });
            parts.push(`is ${rule.status} until the start of its next turn`);
            const c = tokenDoc.combatant;
            if (c) await c.setFlag(MODULE_ID, 'tempStatus', [...new Set([...(c.getFlag(MODULE_ID, 'tempStatus') ?? []), rule.status])]);
        } catch (err) { console.warn(`${MODULE_ID} ${LOG} could not apply ${rule.status}`, err); }
    }

    if (ended) { try { await effect.delete(); } catch { /* already gone */ } }
    if (parts.length) await say(tokenDoc, `<strong>${tokenDoc.name}</strong>: <em>${effect.name}</em>, ${parts.join(', ')}.`);
    return { lost };
}

// The grappler lets go: remove the grappled condition (from the effect's owner) that this creature caused.
async function releaseGrapples(grapplerActor, ruleEffect) {
    const held = ruleEffect.parent?.effects?.filter(e => e.statuses?.has('grappled') && originActor(e)?.uuid === grapplerActor.uuid) ?? [];
    for (const e of held) { try { await e.delete(); } catch { /* ignore */ } }
}

// The creatures grappling this actor (the actor is the one being held).
function grapplersOf(actor) {
    const found = [];
    for (const c of game.combat?.combatants ?? []) {
        if (!c.actor || c.actor === actor) continue;
        // The creature being held has a grappled effect whose origin is the grappler.
        const held = actor.effects.find(e => e.statuses?.has('grappled') && originActor(e)?.uuid === c.actor.uuid);
        if (held) found.push(c);
    }
    return found;
}

function originActor(effect) {
    try {
        const o = effect.origin ? fromUuidSync(effect.origin) : null;
        return o?.actor ?? (o?.documentName === 'Actor' ? o : o?.parent) ?? null;
    } catch { return null; }
}

/* ------------------------------------------------------------------ */
/*  Turn start and turn end                                            */
/* ------------------------------------------------------------------ */

async function runRules(combatant, when) {
    const actor = combatant.actor;
    const tokenDoc = combatant.token;
    if (!actor || !tokenDoc) return { lost: false };
    let lost = false;

    // Conditions put on until "the start of its next turn" end now.
    if (when === 'start') {
        const temp = combatant.getFlag(MODULE_ID, 'tempStatus') ?? [];
        for (const id of temp) { try { await actor.toggleStatusEffect(id, { active: false }); } catch { /* ignore */ } }
        if (temp.length) await combatant.unsetFlag(MODULE_ID, 'tempStatus');
    }

    for (const effect of actor.effects.contents.filter(e => isActive(e) && ruleOf(e).when === when)) {
        const rule = ruleOf(effect);
        try {
            if (rule.affects === 'grapplers') {
                // Cactus Skin: each creature grappling the owner at the end of the owner's turn.
                for (const c of grapplersOf(actor)) {
                    if (c.token) await applyRule(c.token, effect, rule, { releaseGrapple: true });
                }
            } else {
                const r = await applyRule(tokenDoc, effect, rule);
                if (r.lost) lost = true;
            }
        } catch (err) {
            console.error(`${MODULE_ID} ${LOG} ${effect.name} on ${combatant.name} failed`, err);
        }
    }
    return { lost };
}

const hasRules = (combatant, when) =>
    !!combatant.actor?.effects.some(e => isActive(e) && ruleOf(e).when === when)
    || (when === 'start' && !!combatant.getFlag(MODULE_ID, 'tempStatus')?.length);

// GM side
api.socketFns.trRunEnd = async (combatId, combatantId) => {
    const combatant = game.combats.get(combatId)?.combatants.get(combatantId);
    if (combatant) await runRules(combatant, 'end');
};

const turnKey = (combat, combatant) => `${combat.round}:${combatant.id}`;

api.turnRules = {
    // Before the creature's prompt: the GM runs the start-of-turn rules; everyone else waits for them.
    async beforeTurn(combat, combatant) {
        if (!combatant) return { lost: false };
        const key = turnKey(combat, combatant);
        const gm = activeGM();
        if (!gm) return { lost: false };
        if (game.user.id === gm.id) {
            const { lost } = await runRules(combatant, 'start');
            if (lost) {
                await combatant.setFlag(MODULE_ID, 'lostTurn', key);
                await combatant.unsetFlag(MODULE_ID, 'deferred'); // its declared actions are cancelled
                await combatant.token?.unsetFlag(MODULE_ID, 'plan');
                await say(combatant.token, `<strong>${combatant.name}</strong> loses this turn. Its declared actions are cancelled.`);
            }
            await combatant.setFlag(MODULE_ID, 'turnRulesKey', key);
        } else if (hasRules(combatant, 'start')) {
            const until = Date.now() + 120000;
            while (Date.now() < until && combatant.getFlag(MODULE_ID, 'turnRulesKey') !== key) {
                await new Promise(resolve => setTimeout(resolve, 300));
            }
        }
        return { lost: combatant.getFlag(MODULE_ID, 'lostTurn') === key };
    },

    // When the turn is about to move on: the GM runs the end-of-turn rules.
    async end(combatId, combatantId) {
        const combatant = game.combats.get(combatId)?.combatants.get(combatantId);
        if (!combatant || !hasRules(combatant, 'end')) return;
        if (game.user.isGM) await runRules(combatant, 'end');
        else await api.socket.executeAsGM('trRunEnd', combatId, combatantId);
    }
};

/* ------------------------------------------------------------------ */
/*  The "Turn rule" section on an effect's sheet                       */
/* ------------------------------------------------------------------ */

Hooks.on('renderActiveEffectConfig', (app, html) => {
    try {
        const root = html instanceof HTMLElement ? html : html?.[0];
        if (!root || root.querySelector(`.${MODULE_ID}-turnrule`)) return;
        const effect = app.document ?? app.object;
        const r = effect?.flags?.[MODULE_ID]?.turnRule ?? {};
        const f = k => `flags.${MODULE_ID}.turnRule.${k}`;
        const opts = (list, current) => list.map(([v, l]) => `<option value="${v}" ${String(current ?? '') === String(v) ? 'selected' : ''}>${l}</option>`).join('');
        const abilities = Object.entries(CONFIG.DND5E?.abilities ?? {}).map(([k, v]) => [k, v.label]);
        const dmgTypes = Object.entries(CONFIG.DND5E?.damageTypes ?? {}).map(([k, v]) => [k, v.label]);
        const statuses = (CONFIG.statusEffects ?? []).map(s => [s.id, game.i18n.localize(s.name ?? s.label ?? s.id)]);
        const row = (label, input, hint = '') => `<div class="form-group"><label>${label}</label><div class="form-fields">${input}</div>${hint ? `<p class="hint">${hint}</p>` : ''}</div>`;
        const text = (k, v, ph = '') => `<input type="text" name="${f(k)}" value="${v ?? ''}" placeholder="${ph}">`;

        const box = document.createElement('fieldset');
        box.className = `${MODULE_ID}-turnrule`;
        box.innerHTML = `<legend>Turn rule (Action Initiative)</legend>
            ${row('When', `<select name="${f('when')}">${opts([['', 'Never'], ['start', 'Start of the creature\'s turn'], ['end', 'End of the creature\'s turn']], r.when)}</select>`)}
            ${row('Applies to', `<select name="${f('affects')}">${opts([['', 'The creature with this effect'], ['grapplers', 'Creatures grappling it']], r.affects)}</select>`)}
            ${row('Saving throw', `<select name="${f('save.ability')}">${opts([['', 'No save'], ...abilities], r.save?.ability)}</select>
                <input type="number" name="${f('save.dc')}" value="${r.save?.dc ?? ''}" placeholder="DC" style="max-width:5em">`)}
            ${row('On a success', `<select name="${f('onSuccess')}">${opts([['', 'Nothing'], ['end', 'End the effect']], r.onSuccess)}</select>`)}
            ${row('Damage on a success', text('successDamage', r.successDamage, 'e.g. 1d8'))}
            ${row('Damage', `${text('damage.formula', r.damage?.formula, 'e.g. 2d4')}
                <select name="${f('damage.type')}">${opts([['', 'Untyped'], ...dmgTypes], r.damage?.type)}</select>`, 'On a failed save, or every turn when there is no save.')}
            ${row('On a failure', `<select name="${f('onFail')}">${opts([['', 'Nothing'], ['lose', 'Lose the turn']], r.onFail)}</select>`)}
            ${row('Roll a die', `${text('die.formula', r.die?.formula, 'e.g. 1d4')}`, 'Instead of a save. Fill in the numbers below.')}
            ${row('Lose the turn on', text('die.lose', r.die?.lose, 'e.g. 1'))}
            ${row('End the effect on', text('die.end', r.die?.end, 'e.g. 1'))}
            ${row('Condition until its next turn', `<select name="${f('status')}">${opts([['', 'None'], ...statuses], r.status)}</select>`)}
            ${row('Immune after a success (hours)', `<input type="number" name="${f('immuneHours')}" value="${r.immuneHours ?? ''}" placeholder="24" style="max-width:5em">`, 'Adds a reminder effect to the creature.')}`;
        const host = root.querySelector('.tab[data-tab="details"]') ?? root.querySelector('form') ?? root;
        host.append(box);
    } catch (err) {
        console.warn(`${MODULE_ID} ${LOG} could not add the turn rule section`, err);
    }
});
