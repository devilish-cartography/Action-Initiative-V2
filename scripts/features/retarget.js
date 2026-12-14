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

Hooks.once('init', () => {
    game.settings.register(MODULE_ID, 'retargetMovement', {
        name: 'Count movement when changing targets',
        hint: 'A creature making a melee attack may pick a target it could walk up to this turn: its reach plus its speed. Speed comes from the character sheet, so Haste, Longstrider, Expeditious Retreat and the like are counted. For anything else, give the creature an Active Effect with the key flags.action-initiative.extraMovement (mode Add, value in feet). Ranged attacks only use their range.',
        scope: 'world',
        config: true,
        type: Boolean,
        default: true
    });
});

const enabled = () => game.settings.get(MODULE_ID, 'enableRetarget');

// Feet a creature can move this turn: its best walking or flying speed from the sheet (spell and feature effects
// such as Haste are already in it), plus any extra from the flag below. Metres are converted to feet.
function movementOf(token) {
    if (!game.settings.get(MODULE_ID, 'retargetMovement')) return 0;
    const m = token.actor?.system?.attributes?.movement;
    if (!m) return 0;
    const factor = m.units === 'm' ? 10 / 3 : m.units === 'km' ? 3280 : m.units === 'mi' ? 5280 : 1;
    const speed = Math.max(Number(m.walk) || 0, Number(m.fly) || 0) * factor;
    const extra = Number(token.actor.getFlag(MODULE_ID, 'extraMovement')) || 0;
    return Math.max(0, speed + extra);
}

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
    const placeholder = text => extras.push({
        key: 'retarget',
        html: `<div class="form-group"><label>Target</label><select name="retarget" disabled><option value="original">${text}</option></select></div>`,
        read: () => 'original'
    });
    if (!activity || !attacker) return placeholder('No attack declared');

    const originalUuids = new Set(attack.originalTargets ?? []);
    const originals = [...originalUuids].map(uuid => fromUuidSync(uuid)?.object).filter(t => t && !isDefeated(t));
    const reach = reachOf(activity);
    const melee = activity.attack?.type?.value !== 'ranged';
    const moveFeet = melee ? movementOf(attacker) : 0; // only melee attackers need to walk up to a target
    const coverOf = t => globalThis.ActionInitiativeAPI?.cover?.measure(attacker, t) ?? { level: 0, label: '' };
    const candidates = canvas.tokens.placeables.filter(t =>
        t.document.id !== attacker.document.id
        && t.actor
        && !t.document.hidden
        && !isDefeated(t)
        && !originalUuids.has(t.document.uuid)
        && withinReach(attacker, t, reach + moveFeet)
        && coverOf(t).level < 3); // total cover: can't be targeted
    if (!candidates.length) return placeholder(originals.length ? `Original target (${originals.map(t => t.name).join('; ')}). No one else in reach` : 'No one else in reach');

    // How far the attacker must walk before the target is in reach, in feet (0 = already there).
    const walkTo = t => {
        if (!moveFeet) return 0;
        let d;
        try { d = canvas.grid.measurePath([attacker.center, t.center]).distance; } catch { return 0; }
        const allowance = ((attacker.document.width + t.document.width) / 2 - 1) * canvas.grid.distance;
        return Math.max(0, Math.ceil(d - allowance - reach - 0.01));
    };
    const moveText = t => { const w = walkTo(t); return w > 0 ? `move ${w} ft first` : ''; };
    const withCover = t => { const c = coverOf(t); return [t.name, moveText(t), c.label].filter(Boolean).join(', '); };
    const originalLabel = originals.length ? originals.map(withCover).join('; ') : 'none available';
    const options = [`<option value="original" ${originals.length ? 'selected' : ''}>Original target (${originalLabel})</option>`]
        .concat(candidates.map((t, i) =>
            `<option value="${t.document.uuid}" ${!originals.length && i === 0 ? 'selected' : ''}>${t.name} (${[`${PENALTY} to the attack`, moveText(t), coverOf(t).label].filter(Boolean).join(', ')})</option>`));

    extras.push({
        key: 'retarget',
        html: `
            <div class="form-group"><label>Target</label>
                <select name="retarget">${options.join('')}</select></div>
            <p class="hint">Changing targets is a last-minute decision: the attack gets ${PENALTY}.
            Only creatures within reach${moveFeet ? ` or within ${Math.round(moveFeet)} ft of walking` : ''} are listed.${moveFeet ? ' Move the token yourself before the attack if it says to.' : ''}</p>`,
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
    ctx.penalty = Number(PENALTY); // used when the roll made at declaration is reused
    ctx.notes.push(`target changed to ${newTarget.name}: ${PENALTY}`);
});

/* ---- After a move that was stopped: pick a new target if the old one is out of reach ---- */

globalThis.ActionInitiativeAPI.retargetAfterMove = async ({ combatant, entry, extraAnswers, tokenDoc }) => {
    if (!enabled()) return;
    const activity = fromUuidSync(entry.activityUuid);
    const attacker = tokenDoc?.object;
    if (!activity || !attacker) return;

    const choice = extraAnswers.retarget ?? 'original';
    const current = (choice === 'original' ? (entry.originalTargets ?? []) : [choice])
        .map(uuid => fromUuidSync(uuid)?.object).filter(t => t && !isDefeated(t));
    const reach = reachOf(activity);
    // Measure from where the token really is now, not from where it is still sliding to.
    const size = canvas.grid.size;
    const here = {
        center: { x: tokenDoc.x + tokenDoc.width * size / 2, y: tokenDoc.y + tokenDoc.height * size / 2 },
        document: tokenDoc
    };
    if (current.some(t => withinReach(here, t, reach))) return; // still in reach: nothing to do

    const coverOf = t => globalThis.ActionInitiativeAPI?.cover?.measure(attacker, t) ?? { level: 0, label: '' };
    const candidates = canvas.tokens.placeables.filter(t =>
        t.document.id !== tokenDoc.id && t.actor && !t.document.hidden && !isDefeated(t)
        && !current.some(c => c.document.id === t.document.id)
        && withinReach(here, t, reach) && coverOf(t).level < 3);
    const who = current.length ? current.map(t => t.name).join('; ') : 'the original target';
    if (!candidates.length) {
        ui.notifications.warn(`${combatant.name} was stopped and ${who} is out of reach, and no one else is in reach.`);
        return;
    }
    const options = candidates.map((t, i) =>
        `<option value="${t.document.uuid}" ${i === 0 ? 'selected' : ''}>${[t.name, coverOf(t).label].filter(Boolean).join(', ')}</option>`).join('');
    const picked = await foundry.applications.api.DialogV2.wait({
        window: { title: `${combatant.name}: new target` },
        content: `<p>The move was stopped, so <strong>${who}</strong> is out of reach. Pick another target (${PENALTY} to the attack).</p>
            <div class="form-group"><label>Target</label><select name="newTarget">${options}</select></div>`,
        buttons: [{
            action: 'go', label: 'Attack this target', default: true,
            callback: (event, button) => button.form?.elements?.newTarget?.value
        }],
        rejectClose: false
    });
    if (picked) extraAnswers.retarget = picked;
};
