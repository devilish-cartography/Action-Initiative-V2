/*
 * Feature: Change Target (-2)
 *
 * On a creature's turn, if its stored attack can't be made against the original target, or the player
 * would rather not, they may pick a different creature within reach. Making that last-minute decision
 * costs -2 on the attack roll.
 *
 * This file is self-contained. It talks to the main script only through these hooks:
 *   actionInitiative.deferAttack            (entry, { activity, combatant })    remember the declared targets
 *   actionInitiative.turnPromptFields       ({ combatant, entries, extras })    add a "Target" choice to the turn prompt
 *   actionInitiative.preDeferredAttack      (ctx)                               retarget and apply the -2
 *
 * To switch it off: untick "Allow Changing Targets" in the module settings, or remove this file from
 * "esmodules" in module.json.
 */

const MODULE_ID = 'action-initiative';
const PENALTY = '-2';

Hooks.once('init', () => {
    game.settings.register(MODULE_ID, 'enableRetarget', {
        name: 'Allow Changing Targets (-2)',
        hint: 'On a creature\'s turn, its stored attack can be aimed at a different creature within reach. The attack roll gets -2.',
        scope: 'world',
        config: true,
        type: Boolean,
        default: true
    });
});

const enabled = () => game.settings.get(MODULE_ID, 'enableRetarget');

/* ---- Helpers ---- */

function isDefeated(token) {
    return !!token.combatant?.isDefeated || token.actor?.system?.attributes?.hp?.value === 0;
}

// Reach for melee attacks, range for ranged attacks; 5 if the activity doesn't say.
function reachOf(activity) {
    const range = activity.range ?? {};
    const ranged = activity.attack?.type?.value === 'ranged';
    const value = ranged
        ? (range.value ?? activity.item?.system?.range?.value)
        : (range.reach ?? activity.item?.system?.range?.reach);
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 5;
}

// Distance between the edges of two tokens, measured the way reach is (adjacent = one square).
function withinReach(a, b, reach) {
    let centreDistance;
    try {
        centreDistance = canvas.grid.measurePath([a.center, b.center]).distance;
    } catch {
        centreDistance = Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y) / canvas.grid.size * canvas.grid.distance;
    }
    const sizeAllowance = ((a.document.width + b.document.width) / 2 - 1) * canvas.grid.distance;
    return centreDistance - sizeAllowance <= reach + 0.01;
}

function setTargets(tokens) {
    tokens.forEach((token, index) => token.setTarget(true, { releaseOthers: index === 0, groupSelection: true }));
}

/* ---- Declaring: remember who was targeted ---- */

Hooks.on('actionInitiative.deferAttack', entry => {
    if (!enabled()) return;
    entry.originalTargets = [...game.user.targets].map(t => t.document.uuid);
});

/* ---- Turn prompt: offer the choice ---- */

Hooks.on('actionInitiative.turnPromptFields', ({ combatant, entries, extras }) => {
    if (!enabled()) return;
    const attack = entries.find(e => e.type === 'attack');
    const activity = attack ? fromUuidSync(attack.activityUuid) : null;
    const attacker = combatant.token?.object;
    if (!activity || !attacker) return;

    const originalUuids = new Set(attack.originalTargets ?? []);
    const originals = [...originalUuids].map(uuid => fromUuidSync(uuid)?.object).filter(t => t && !isDefeated(t));
    const reach = reachOf(activity);
    const coverOf = t => globalThis.ActionInitiativeAPI?.cover?.measure(attacker, t) ?? { level: 0, label: '' };
    const candidates = canvas.tokens.placeables.filter(t =>
        t.document.id !== attacker.document.id
        && t.actor
        && !t.document.hidden
        && !isDefeated(t)
        && !originalUuids.has(t.document.uuid)
        && withinReach(attacker, t, reach)
        && coverOf(t).level < 3); // total cover: can't be targeted
    if (!candidates.length) return;

    const withCover = t => { const c = coverOf(t); return c.label ? `${t.name}, ${c.label}` : t.name; };
    const originalLabel = originals.length ? originals.map(withCover).join('; ') : 'none available';
    const options = [`<option value="original" ${originals.length ? 'selected' : ''}>Original target (${originalLabel})</option>`]
        .concat(candidates.map((t, i) =>
            `<option value="${t.document.uuid}" ${!originals.length && i === 0 ? 'selected' : ''}>${t.name} (${PENALTY} to the attack${coverOf(t).label ? `, ${coverOf(t).label}` : ''})</option>`));

    extras.push({
        key: 'retarget',
        html: `
            <div class="form-group"><label>Target</label>
                <select name="retarget">${options.join('')}</select></div>
            <p class="hint">Changing targets is a last-minute decision: the attack gets ${PENALTY}.
            Only creatures within reach are listed.</p>`,
        read: form => form?.elements?.retarget?.value ?? 'original'
    });
});

/* ---- Rolling: apply the choice ---- */

Hooks.on('actionInitiative.preDeferredAttack', ctx => {
    if (!enabled()) return;
    const choice = ctx.extraAnswers?.retarget ?? 'original';
    const originals = (ctx.entry.originalTargets ?? []).map(uuid => fromUuidSync(uuid)?.object).filter(Boolean);

    if (choice === 'original') {
        if (originals.length) setTargets(originals); // put the declared targets back, in case they were changed since
        return;
    }

    const newTarget = fromUuidSync(choice)?.object;
    if (!newTarget) return;
    setTargets([newTarget]);
    ctx.rollConfig.rolls = [{ parts: [PENALTY], options: {} }];
    ctx.notes.push(`target changed to ${newTarget.name}: ${PENALTY}`);
});
