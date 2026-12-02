const moduleID = 'action-initiative';

const lg = x => console.log(x);

let timerInterval;
let socket;


Hooks.once('init', () => {
    libWrapper.register(moduleID, 'CONFIG.Combat.documentClass.prototype._sortCombatants', newSortCombatants, 'OVERRIDE');
    libWrapper.register(moduleID, 'CONFIG.Token.objectClass.prototype._drawEffects', drawTargets, 'WRAPPER');
    // Every activity type except Cast and Forward (they hand over to another activity, which prompts itself).
    for (const [type, cfg] of Object.entries(CONFIG.DND5E.activityTypes)) {
        if (['cast', 'forward'].includes(type)) continue;
        libWrapper.register(moduleID, `CONFIG.DND5E.activityTypes.${type}.documentClass.prototype.use`, useActivity, 'WRAPPER');
    }
    libWrapper.register(moduleID, 'CONFIG.DND5E.activityTypes.attack.documentClass.prototype.rollAttack', rollAttack, 'WRAPPER');
    libWrapper.register(moduleID, 'CONFIG.DND5E.activityTypes.attack.documentClass.prototype.rollDamage', gateDamage, 'WRAPPER');
    // Skills, tools, ability checks and saving throws.
    for (const fn of ['rollSkill', 'rollToolCheck', 'rollAbilityCheck', 'rollSavingThrow']) {
        libWrapper.register(moduleID, `CONFIG.Actor.documentClass.prototype.${fn}`, rollWithDeclaration, 'WRAPPER');
    }
    libWrapper.register(moduleID, 'CONFIG.Combatant.documentClass.prototype.getGroupingKey', getGroupingKey, 'OVERRIDE');
    libWrapper.register(moduleID, 'CONFIG.Combat.documentClass.prototype.nextTurn', nextTurnWrapper, 'WRAPPER');
    libWrapper.register(moduleID, 'foundry.applications.sidebar.tabs.CombatTracker.prototype._getEntryContextOptions', newCombatantEntryOptions, 'WRAPPER');

    game.settings.register(moduleID, 'timerDuration', {
        name: "Timer Duration",
        hint: "Time in seconds.",
        type: new foundry.data.fields.NumberField({ step: 1 }),
        scope: 'world',
        config: true,
        default: 60,
        requiresReload: true,
        onChange: () => {
            game.settings.set(moduleID, 'timerCurrentTime', 0);
        }
    });

    game.settings.register(moduleID, 'preplanMovement', {
        name: 'Pre-plan Movement While Declaring',
        hint: 'While your round is in the declaring phase, dragging your token records a planned move (shown as a ghost) instead of moving it. Turn this off on your own computer to move tokens normally.',
        scope: 'client',
        config: true,
        type: Boolean,
        default: true,
        onChange: () => drawPlans()
    });

    game.settings.register(moduleID, 'timerStartTime', {
        scope: 'world',
        type: Number,
        default: 0
    });

    game.settings.register(moduleID, 'timerCurrentTime', {
        scope: 'world',
        type: new foundry.data.fields.NumberField({ min: 0 }),
        default: 0
    });

    game.settings.register(moduleID, 'focusChat', {
        name: 'Show Initiative Rolls in Chat',
        hint: 'When someone declares their initiative, scroll everyone\'s chat to that roll.',
        scope: 'world',
        config: true,
        type: Boolean,
        default: true
    });

    game.settings.register(moduleID, 'enableHideInitiative', {
        name: 'Enable Initiative Hiding',
        scope: 'world',
        config: true,
        type: Boolean,
        default: true,
        requiresReload: true
    });
});

Hooks.once('socketlib.ready', () => {
    socket = socketlib.registerModule(moduleID);
    socket.register('startTimer', startTimer);
    socket.register('showMessage', showMessage);
    socket.register('promoteNext', promoteNext);
});

Hooks.once('ready', () => {
    if (game.settings.get(moduleID, 'timerStartTime')) startTimer();
    if (game.user.isGM && game.modules.get('midi-qol')?.active) {
        ui.notifications.warn('Action Initiative V2: Midi QOL is active. It replaces the attack and damage roll workflow, which can conflict with this module. If attacks misbehave, turn Midi QOL off.', { permanent: true });
    }
});


Hooks.on('renderCombatTracker', (app, html, appData) => {
    const timerDiv = document.createElement('div');
    timerDiv.classList.add(`${moduleID}-timer`);
    timerDiv.style.display = 'flex';
    timerDiv.style['flex-direction'] = 'row';
    timerDiv.style['justify-content'] = 'center';
    const timerText = document.createElement('div');
    const currentTime = game.settings.get(moduleID, 'timerCurrentTime');
    if (currentTime) timerText.innerHTML = 'Time: ' + `${currentTime}`.padStart(2, '0');
    else timerText.innerText = 'Time: --';
    timerText.style.margin = 'auto';
    timerDiv.appendChild(timerText);
    const timerButton = document.createElement('a');
    timerButton.innerHTML = !timerInterval ? '<i class="fa-solid fa-play"></i>' : '<i class="fa-solid fa-arrow-rotate-right"></i>';
    timerDiv.appendChild(timerButton);
    if (game.user.isGM && !currentTime) {
        timerDiv.querySelector('a').addEventListener('click', async () => {
            if (game.paused) return ui.notifications.warn('Cannot start timer while game is paused.');

            await game.settings.set(moduleID, 'timerStartTime', Date.now());
            await game.settings.set(moduleID, 'timerCurrentTime', 0);
            await new Promise(resolve => setTimeout(resolve, 500));
            ui.combat.render();
            return socket.executeForEveryone('startTimer');
        });
    }
    const header = html.querySelector('header.combat-tracker-header');
    header.prepend(timerDiv);

    const combatantOl = html.querySelector('ol.combat-tracker');
    for (const combatantLi of combatantOl.querySelectorAll('li.combatant')) {
        const combatantID = combatantLi.dataset.combatantId;
        const combatant = game.combat.combatants.get(combatantID);
        const initiative = combatant.initiative;
        const acted = hasActed(combatant);
        const initativeRevealed = combatant.isOwner || acted || combatant.getFlag(moduleID, 'initiativeRevealed');

        // Players don't learn which creatures the NPCs are until it's their turn.
        if (!game.user.isGM && !combatant.hasPlayerOwner && !acted && !combatant.isOwner) {
            const nameEl = combatantLi.querySelector('.token-name strong, .token-name .name, .token-name');
            if (nameEl) nameEl.innerText = 'Unknown creature';
            const imgEl = combatantLi.querySelector('img.token-image');
            if (imgEl) imgEl.src = 'icons/svg/mystery-man.svg';
        }

        const initiativeGroup = (initiative === null || !initativeRevealed) ? 'none' : initiative >= 3 ? 'called' : initiative > 2 ? 'ranged' : 'melee';
        const backgroundColorMap = {
            none: 'rgba(0, 0, 0, 0.5)',
            called: 'rgba(74, 200, 31, 0.5)',
            ranged: 'rgba(31, 67, 200, 0.5)',
            melee: 'rgba(200, 31, 31, 0.5)'
        };
        const initiativeDiv = combatantLi.querySelector('div.token-initiative');
        initiativeDiv.style.background = backgroundColorMap[initiativeGroup];
        if (game.user.isGM && !combatant.getFlag(moduleID, 'initiativeRevealed') && !combatant.hasPlayerOwner && game.settings.get(moduleID, 'enableHideInitiative')) initiativeDiv.style.color = 'black';
        if (initiative) {
            const initInput = initiativeDiv.querySelector('input.initiative-input');
            if (initInput) initInput.remove();

            const initString = String(initiative);
            const newText = initString.includes('.') ? initString.split('.')[1].padEnd(2, '0') : initString;

            if (initativeRevealed || game.user.isGM) initiativeDiv.innerText = newText;
            else initiativeDiv.innerText = '?';


            initiativeDiv.addEventListener('click', ev => {
                ev.preventDefault();
                ev.stopPropagation();
                const combatantID = ev.target.closest('li.combatant').dataset.combatantId;
                const combatant = game.combat.combatants.get(combatantID);
                if (!combatant) return;

                const chatMessageID = combatant.getFlag(moduleID, 'chatMessageID');
                const chatMessageEl = ui.chat.element.querySelector(`li[data-message-id="${chatMessageID}"]`);
                if (chatMessageEl) {
                    ui.sidebar.activateTab('chat');
                    chatMessageEl.scrollIntoView();
                }
            });
        }
    }

    // Round phase: who has declared so far, and (for the GM) the button that starts the round.
    const combat = game.combat;
    if (combat?.started) {
        const phaseDiv = document.createElement('div');
        phaseDiv.classList.add(`${moduleID}-phase`);
        phaseDiv.style.cssText = 'display:flex;justify-content:center;align-items:center;gap:0.5em;margin:2px 0;';
        if (phaseOf(combat) === 'declare') {
            const declared = combat.combatants.filter(c => Number.isFinite(c.getFlag(moduleID, 'declaredAt'))).length;
            const label = document.createElement('span');
            label.innerText = `Declaring actions: ${declared}/${combat.combatants.size}`;
            phaseDiv.appendChild(label);
            if (game.user.isGM) {
                const startButton = document.createElement('button');
                startButton.type = 'button';
                startButton.style.cssText = 'width:auto;flex:0 0 auto;line-height:1.4;';
                startButton.innerText = 'Start Round';
                startButton.addEventListener('click', () => activateRound(combat));
                phaseDiv.appendChild(startButton);
            }
        } else {
            phaseDiv.innerText = 'Round in progress';
        }
        header.prepend(phaseDiv);
    }
});

// The old behaviour jumped to turn 0 once everyone had rolled. The GM's Start Round button does that now.
Hooks.on('updateCombatant', (combatant, data, context, id) => {
    if (game.user.id !== game.users.find(u => u.active && u.isGM)?.id) return;

    if (combatant[moduleID]) return combatant[moduleID] = false;

    const combat = combatant.parent;
    if (data.initiative === undefined || !combat?.started || phaseOf(combat) !== 'declare') return;
    if (combat.turns.every(t => t.initiative) && combat.turns.length) {
        ui.notifications.info('Everyone has declared. Press Start Round in the combat tracker when you are ready.');
    }
});

Hooks.on('combatRound', (combat, updateData, updateOptions) => onRoundStart(combat));

Hooks.on('targetToken', async (user, targetedToken, isTargeted) => {
    if (!user.isGM) return;

    const controlledTokens = canvas.tokens.controlled;
    for (const controlledToken of controlledTokens) {
        const controlledTokenDoc = controlledToken.document;

        const currentTargets = controlledTokenDoc.getFlag(moduleID, 'targets') || [];
        const index = currentTargets.indexOf(targetedToken.document.uuid);
        if (isTargeted) {
            if (index > -1) continue;
            else currentTargets.push(targetedToken.document.uuid);
        } else {
            if (index > -1) currentTargets.splice(index, 1);
            else continue;
        }

        await controlledTokenDoc.setFlag(moduleID, 'targets', currentTargets);
        controlledToken._applyRenderFlags({ redrawEffects: true });
    }
});

Hooks.on('hoverToken', (token, hoverIn) => {
    const tokenDoc = token.document;
    const targets = tokenDoc.getFlag(moduleID, 'targets') || [];
    if (!targets.length) return;

    for (const targetUuid of targets) {
        const target = fromUuidSync(targetUuid)?.object;
        if (!target) continue;

        if (hoverIn) target._drawTarget({ color: 'black' });
        else target._refreshTarget();
    }
});

Hooks.on('pauseGame', async isPaused => {
    if (isPaused) {
        if (game.user === game.users.find(u => u.isGM && u.active)) {
            const delta = Date.now() - game.settings.get(moduleID, 'timerStartTime');
            const timerDuration = Math.max(0, game.settings.get(moduleID, 'timerDuration') - Math.floor(delta / 1000));
            await game.settings.set(moduleID, 'timerCurrentTime', timerDuration);
        }
        if (timerInterval) clearInterval(timerInterval);
    } else {
        if (game.user === game.users.find(u => u.isGM && u.active)) {
            const timerDuration = game.settings.get(moduleID, 'timerDuration');
            const offsetSec = timerDuration - game.settings.get(moduleID, 'timerCurrentTime');
            const newStartTime = Date.now() - (1000 * offsetSec);
            await game.settings.set(moduleID, 'timerStartTime', newStartTime);
            await game.settings.set(moduleID, 'timerCurrentTime', 0);
            await new Promise(resolve => setTimeout(resolve, 1000));
            return socket.executeForEveryone('startTimer');
        }
    }
});

Hooks.on('dnd5e.rollInitiative', (actor, combatants) => {
    for (const combatant of combatants) {
        const oldInitiative = combatant.initiative;
        const oldInitString = `${oldInitiative}`.padStart(2, 0);
        const initiative = Number(`3.${oldInitString}`);
        combatant.update({ initiative })
    }
});


async function onRoundStart(combat) {
    decisions.clear();
    ui.combat.render();

    if (game.user === game.users.find(u => u.isGM && u.active)) {
        for (const token of canvas.tokens.placeables) {
            if ((token.document?.getFlag(moduleID, 'targets') || []).length) {
                await token.document.unsetFlag(moduleID, 'targets');
                token._applyRenderFlags({ redrawEffects: true });
            }
        }
        await game.settings.set(moduleID, 'timerStartTime', 0);
        await game.settings.set(moduleID, 'timerCurrentTime', 0);
        await combat.resetAll();
        const promises = [combat.setFlag(moduleID, 'phase', 'declare')];
        game.combat.combatants.forEach(c => {
            promises.push(c.setFlag(moduleID, 'initiativeRevealed', false));
            if (c.getFlag(moduleID, 'pendingDamage')) promises.push(c.unsetFlag(moduleID, 'pendingDamage'));
            if (c.getFlag(moduleID, 'declaredAt') !== undefined) promises.push(c.unsetFlag(moduleID, 'declaredAt'));
            if (c.getFlag(moduleID, 'actedIndex') !== undefined) promises.push(c.unsetFlag(moduleID, 'actedIndex'));
            if (c.token?.getFlag(moduleID, 'plan')) promises.push(c.token.unsetFlag(moduleID, 'plan'));
        });
        await Promise.all(promises);
        if (timerInterval) clearInterval(timerInterval);
        timerInterval = null;
    }
};

function startTimer() {
    if (timerInterval) clearInterval(timerInterval);
    const startTime = game.settings.get(moduleID, 'timerStartTime');
    if (!startTime) return;
    if (game.paused) return;

    timerInterval = setInterval(function () {
        const delta = Date.now() - startTime;
        const timerDuration = game.settings.get(moduleID, 'timerDuration') - Math.floor(delta / 1000);
        const timerDivs = document.querySelectorAll(`div.${moduleID}-timer`);
        for (const timerDiv of timerDivs) {
            const timerText = timerDiv.querySelector('div');
            if (timerDuration <= 0) {
                clearInterval(timerInterval);
                timerInterval = null;
                timerText.innerText = 'Time: --';

                if (game.user === game.users.find(u => u.isGM && u.active)) {
                    game.settings.set(moduleID, 'timerStartTime', 0);
                    return ui.combat.render();
                }
            } else timerText.innerText = 'Time: ' + `${timerDuration}`.padStart(2, '0');
        }

    }, 100);
}

/* ------------------------------------------------------------------ */
/*  Round phases: declare, then reveal one creature at a time          */
/* ------------------------------------------------------------------ */
/*
 * Each round starts in the "declare" phase. The tracker lists creatures in the order they declared
 * (undeclared ones last). When the GM presses Start Round the phase becomes "active". From then on the
 * tracker shows, at the top, the creatures that have had their turn started, in initiative order. Each
 * time a turn ends, the declared creature with the highest initiative among the rest is pulled up to
 * the next spot. Everyone else stays in declaration order below, so the full order is never shown early.
 */

const phaseOf = combat => combat?.getFlag(moduleID, 'phase') ?? 'declare';
const hasActed = combatant => Number.isFinite(combatant.getFlag(moduleID, 'actedIndex'));

function newSortCombatants(a, b) {
    const tie = a.id > b.id ? 1 : -1;
    const ai = a.getFlag(moduleID, 'actedIndex');
    const bi = b.getFlag(moduleID, 'actedIndex');
    if (Number.isFinite(ai) && Number.isFinite(bi)) return (ai - bi) || tie;
    if (Number.isFinite(ai)) return -1;
    if (Number.isFinite(bi)) return 1;

    const ad = a.getFlag(moduleID, 'declaredAt');
    const bd = b.getFlag(moduleID, 'declaredAt');
    if (Number.isFinite(ad) && Number.isFinite(bd)) return (ad - bd) || tie;
    if (Number.isFinite(ad)) return -1;
    if (Number.isFinite(bd)) return 1;
    return (a.name ?? '').localeCompare(b.name ?? '') || tie;
}

// GM only: move the not-yet-acted creature with the highest initiative up to the next spot.
async function promoteNext(combatId) {
    const combat = game.combats.get(combatId);
    if (!combat) return null;
    const remaining = combat.combatants.filter(c => !hasActed(c));
    if (!remaining.length) return null;
    remaining.sort((a, b) => ((b.initiative ?? -Infinity) - (a.initiative ?? -Infinity)) || (a.id > b.id ? 1 : -1));
    const next = remaining[0];
    await next.setFlag(moduleID, 'actedIndex', combat.combatants.size - remaining.length);
    return next.id;
}

// GM presses Start Round.
async function activateRound(combat) {
    await combat.setFlag(moduleID, 'phase', 'active');
    await promoteNext(combat.id);
    await combat.update({ turn: 0 });
    if (combat.combatant) await revealMessagesFor(combat.combatant); // harmless if the turn-change hook already did
}

// Ending a turn first pulls the next creature up the list, then Foundry moves on to it.
async function nextTurnWrapper(wrapped, ...args) {
    if (phaseOf(this) === 'active') {
        if (game.user.isGM) await promoteNext(this.id);
        else if (socket) await socket.executeAsGM('promoteNext', this.id);
    }
    return wrapped(...args);
}

/* Chat: while declaring, a creature's rolls and cards are whispered to the GM (and the roller). */
Hooks.on('preCreateChatMessage', message => {
    const combat = game.combat;
    if (!combat?.started || phaseOf(combat) !== 'declare') return;
    if (message.whisper?.length) return;
    if (!(message.rolls?.length || (message.type && message.type !== 'base'))) return;

    const actorId = message.speaker?.actor;
    const combatant = actorId ? combat.combatants.find(c => c.actorId === actorId) : null;
    if (!combatant || hasActed(combatant)) return;

    const gms = game.users.filter(u => u.isGM).map(u => u.id);
    const author = message.author?.id ?? game.user.id;
    message.updateSource({
        whisper: [...new Set([...gms, author])],
        [`flags.${moduleID}.hiddenFor`]: combatant.id
    });
});

// When a creature's turn starts, its hidden messages are shown to everyone and the chat jumps to them.
async function revealMessagesFor(combatant) {
    const hidden = game.messages.filter(m => m.getFlag(moduleID, 'hiddenFor') === combatant.id);
    for (const m of hidden) {
        await m.update({ whisper: [], [`flags.${moduleID}.-=hiddenFor`]: null });
    }
    if (hidden.length) focusChat(hidden[hidden.length - 1].id);
}

async function drawTargets(wrapped) {
    await wrapped();

    const promises = [];
    const targets = this.document.getFlag(moduleID, 'targets') || [];
    for (const targetUuid of targets) {
        const targetToken = await fromUuid(targetUuid);
        if (!targetToken) continue;

        const img = targetToken.texture.src;
        promises.push(this._drawEffect(img));
    }
    await Promise.allSettled(promises);

    this.effects.sortChildren();
    this.effects.renderable = true;
    this.renderFlags.set({ refreshEffects: true });
}

/* ------------------------------------------------------------------ */
/*  Declaring an action for initiative                                 */
/* ------------------------------------------------------------------ */
/*
 * While in combat, an Action or Bonus Action (item, feature, spell, skill, tool, ability check or
 * saving throw) first asks "Update Initiative?". If the player says Yes, a d20 is tied to the action
 * and the result sets their place in initiative:
 *   - The d20 uses the action's ability score. With no ability score it is a flat d20.
 *   - The whole number is the group: 3 = support / non-damaging, 2 = ranged or spell damage, 1 = melee.
 *   - The decimals are the d20 total (then the Dex score if dnd5e's Dex tiebreaker is on).
 * Reactions (and anything that is not an Action or Bonus Action) never prompt.
 */

// Activity decisions made when an activity was used, waiting for its attack roll: activity uuid -> 'yes' | 'no'
const decisions = new Map();
// Set while a wrapped action is running, so one action never prompts twice.
let declaring = false;

function getCombatantFor(actor) {
    if (!actor?.inCombat || !game.combat) return null;
    const token = actor.token ?? actor.getActiveTokens(false, true)[0];
    const combatant = token?.combatant;
    return combatant && game.combat.combatants.has(combatant.id) ? combatant : null;
}

// Only Action and Bonus Action prompt. Reactions, free/passive/timed uses and the like do not.
function activationDeclares(activity) {
    return ['action', 'bonus'].includes(activity.activation?.type);
}

async function useActivity(wrapped, ...args) {
    const activity = this;
    const actor = activity.actor;
    const combatant = getCombatantFor(actor);
    if (declaring || !combatant || !activationDeclares(activity)) return wrapped(...args);

    const { choice, mode } = await updateInitiativeConfirmationDialog();
    if (choice === 'cancel') return;

    // dnd5e starts the attack roll from inside use(), so the decision must be recorded first.
    if (activity.type === 'attack') decisions.set(activity.uuid, { choice, mode });

    declaring = true;
    let results;
    try {
        results = await wrapped(...args);
    } finally {
        declaring = false;
    }
    if (!results) { // the player backed out of the usage dialog
        decisions.delete(activity.uuid);
        return results;
    }

    if (activity.type !== 'attack' && choice === 'yes') await rollActivityInitiative(activity, combatant, mode);
    return results;
}

// Attack rolls go straight out (no roll dialog) once Yes or No has been chosen.
async function rollAttack(wrapped, config = {}, dialog = {}, message = {}) {
    const activity = this;
    const combatant = getCombatantFor(activity.actor);
    if (!combatant || !activationDeclares(activity)) return wrapped(config, dialog, message);

    // Already decided when the attack was used: do not ask a second time.
    if (!decisions.has(activity.uuid)) {
        const answer = await updateInitiativeConfirmationDialog();
        if (answer.choice === 'cancel') return;
        decisions.set(activity.uuid, answer);
    }
    applyAdvantageMode(config, decisions.get(activity.uuid).mode);
    dialog.configure = false;
    return wrapped(config, dialog, message);
}

Hooks.on('dnd5e.rollAttackV2', async (rolls, data) => {
    const activity = data.subject;
    const roll = rolls?.[0];
    if (!activity || !roll) return;

    const choice = decisions.get(activity.uuid)?.choice;
    decisions.delete(activity.uuid);
    if (!choice) return;

    // Only the user who rolled it handles it.
    if (roll.parent && roll.parent.author?.id && roll.parent.author.id !== game.user.id) return;

    const combatant = getCombatantFor(activity.actor);
    if (!combatant) return;

    // Hold the damage roll until this combatant's turn (whether or not they declared initiative).
    await saveDamageForTurn(combatant, activity, roll);

    if (choice !== 'yes') return;
    const isRanged = activity.attack?.type?.value === 'ranged';
    await setInitiative(combatant, isRanged ? 2 : 1, roll.total, roll.parent?.id);
});

/* ------------------------------------------------------------------ */
/*  Damage waits for the combatant's turn                              */
/* ------------------------------------------------------------------ */

let damageBypass = false;

async function saveDamageForTurn(combatant, activity, roll) {
    const pending = (combatant.getFlag(moduleID, 'pendingDamage') ?? []).filter(p => p.activityUuid !== activity.uuid);
    pending.push({
        activityUuid: activity.uuid,
        userId: game.user.id,
        name: activity.item.name,
        attackTotal: roll.total,
        ability: roll.options?.ability,
        ammunition: roll.options?.ammunition,
        attackMode: roll.options?.attackMode,
        isCritical: !!roll.isCritical
    });
    await combatant.setFlag(moduleID, 'pendingDamage', pending);
}

// Blocks the damage button until the combatant's turn (their own turn rolls it through the prompt below).
async function gateDamage(wrapped, config = {}, dialog = {}, message = {}) {
    const activity = this;
    const combatant = getCombatantFor(activity.actor);
    const pending = combatant?.getFlag(moduleID, 'pendingDamage')?.some(p => p.activityUuid === activity.uuid);
    if (damageBypass || !pending) return wrapped(config, dialog, message);

    if (game.combat.combatant?.id === combatant.id) { // it is their turn: roll normally
        await clearPendingDamage(combatant, activity.uuid);
        return wrapped(config, dialog, message);
    }
    ui.notifications.info(`${activity.item.name}: damage is saved until ${combatant.name}'s turn in initiative.`);
}

async function clearPendingDamage(combatant, activityUuid) {
    const left = (combatant.getFlag(moduleID, 'pendingDamage') ?? []).filter(p => p.activityUuid !== activityUuid);
    if (left.length) return combatant.setFlag(moduleID, 'pendingDamage', left);
    return combatant.unsetFlag(moduleID, 'pendingDamage');
}

// When a turn starts, the player who made the attack is asked whether to roll its saved damage.
Hooks.on('combatTurnChange', async combat => {
    const combatant = combat.combatant;
    if (combatant && game.user.id === game.users.find(u => u.active && u.isGM)?.id) await revealMessagesFor(combatant);
    if (combatant) await promptPlannedMove(combatant);
    const pending = combatant?.getFlag(moduleID, 'pendingDamage');
    if (!pending?.length) return;

    for (const entry of pending.filter(p => p.userId === game.user.id)) {
        const activity = fromUuidSync(entry.activityUuid);
        await clearPendingDamage(combatant, entry.activityUuid);
        if (!activity) continue;

        const crit = entry.isCritical ? ' (Critical Hit!)' : '';
        const choice = await foundry.applications.api.DialogV2.wait({
            window: { title: `${combatant.name}'s turn: ${entry.name}` },
            content: `<p>Your attack rolled <strong>${entry.attackTotal}</strong>${crit}. Roll its damage now?</p>`,
            buttons: [
                { action: 'roll', label: 'Roll Damage', default: true },
                { action: 'skip', label: 'It missed / skip' }
            ],
            rejectClose: false
        });
        if (choice !== 'roll') continue;

        damageBypass = true;
        try {
            const { ability, ammunition, attackMode, isCritical } = entry;
            await activity.rollDamage({ ability, ammunition, attackMode, isCritical },
                isCritical ? { options: { defaultButton: 'critical' } } : {});
        } finally {
            damageBypass = false;
        }
    }
});

/* ------------------------------------------------------------------ */
/*  Bring everyone's chat to the declaring roll                        */
/* ------------------------------------------------------------------ */

function showMessage(id, tries = 0) {
    if (!id) return;
    const el = ui.chat?.element?.querySelector(`li[data-message-id="${id}"]`);
    if (!el) { // message may not be drawn yet, or this user may not be allowed to see it
        if (tries < 10) setTimeout(() => showMessage(id, tries + 1), 200);
        return;
    }
    ui.sidebar?.activateTab?.('chat');
    el.scrollIntoView({ block: 'center' });
}

function focusChat(messageId) {
    if (!messageId || !game.settings.get(moduleID, 'focusChat')) return;
    if (socket) socket.executeForEveryone('showMessage', messageId);
    else showMessage(messageId);
}

// Skills, tools, ability checks and saving throws.
async function rollWithDeclaration(wrapped, config = {}, dialog = {}, message = {}) {
    const actor = this;
    const combatant = getCombatantFor(actor);
    const skip = !combatant || declaring
        || config.isConcentration                                   // concentration checks are not actions
        || foundry.utils.getProperty(message, 'data.flags.dnd5e.requestResult'); // GM-requested rolls
    if (skip) return wrapped(config, dialog, message);

    const { choice, mode } = await updateInitiativeConfirmationDialog();
    if (choice === 'cancel') return null;
    applyAdvantageMode(config, mode);
    dialog.configure = false; // roll straight away, no second roll window (same as attacks)
    if (choice !== 'yes') return wrapped(config, dialog, message);

    declaring = true;
    let rolls;
    try {
        rolls = await wrapped(config, dialog, message);
    } finally {
        declaring = false;
    }
    const roll = Array.isArray(rolls) ? rolls[0] : rolls;
    if (roll?.total !== undefined) await setInitiative(combatant, 3, roll.total, roll.parent?.id);
    return rolls;
}

// An activity with no attack roll: roll a d20 plus its ability modifier, or a flat d20 with no ability.
async function rollActivityInitiative(activity, combatant, mode = 'normal') {
    const actor = activity.actor;
    const abilityKey = activity.ability || activity.item?.abilityMod || null;
    const mod = abilityKey ? actor.system.abilities?.[abilityKey]?.mod : undefined;
    const hasMod = Number.isFinite(mod);

    const die = mode === 'advantage' ? '2d20kh' : mode === 'disadvantage' ? '2d20kl' : '1d20';
    const roll = new Roll(hasMod ? `${die} + @mod` : die, { mod });
    await roll.evaluate();
    const modeLabel = mode === 'advantage' ? ', Advantage' : mode === 'disadvantage' ? ', Disadvantage' : '';
    const abilityLabel = (hasMod ? ` (${CONFIG.DND5E.abilities[abilityKey]?.label ?? abilityKey}` : ' (flat d20') + modeLabel + ')';
    const message = await roll.toMessage({
        speaker: ChatMessage.getSpeaker({ actor }),
        flavor: `${combatant.name} rolls for Initiative!${abilityLabel}`
    });

    await setInitiative(combatant, activityGroup(activity), roll.total, message?.id);
}

// 3 = support / no damage, 2 = ranged or spell damage, 1 = touch / melee damage.
function activityGroup(activity) {
    if (activity.type === 'heal') return 3;
    const dealsDamage = (activity.damage?.parts?.length ?? 0) > 0 || activity.type === 'damage';
    if (!dealsDamage) return 3;
    return activity.range?.units === 'touch' ? 1 : 2;
}

// Initiative is stored as group.total (+ Dex tiebreak), e.g. 2.17 or 1.1514.
async function setInitiative(combatant, group, total, chatMessageID) {
    let initiativeString = `${group}.${String(Math.max(0, Math.trunc(total))).padStart(2, '0')}`;
    const tiebreak = game.settings.get('dnd5e', 'initiativeDexTiebreaker');
    const dex = combatant.actor?.system.abilities?.dex?.value;
    if (tiebreak && Number.isFinite(dex)) initiativeString += String(dex).padStart(2, '0');

    if (chatMessageID) await combatant.setFlag(moduleID, 'chatMessageID', chatMessageID);
    // Remember who declared first, for the tracker's declaration order.
    if (!Number.isFinite(combatant.getFlag(moduleID, 'declaredAt'))) await combatant.setFlag(moduleID, 'declaredAt', Date.now());
    const result = await combatant.update({ initiative: Number(initiativeString) });
    focusChat(chatMessageID);
    return result;
}

// Asks Yes / No / Cancel, plus a situational advantage choice for effects the character sheet does not track.
// Resolves to { choice: 'yes' | 'no' | 'cancel', mode: 'normal' | 'advantage' | 'disadvantage' }.
async function updateInitiativeConfirmationDialog() {
    const modeOf = (event, button) => button.form?.elements?.situationalMode?.value ?? 'normal';
    const res = await foundry.applications.api.DialogV2.wait({
        window: { title: 'Update Initiative?' },
        content: `
            <p>If you wish to use this action to declare your initiative select "Yes"</p>
            <div class="form-group">
                <label>Situational roll</label>
                <select name="situationalMode">
                    <option value="normal" selected>Normal</option>
                    <option value="advantage">Advantage</option>
                    <option value="disadvantage">Disadvantage</option>
                </select>
            </div>
            <p class="hint">Use this for anything affecting the roll that isn't set up on the character.
            It combines with any advantage or disadvantage the character already has.</p>`,
        buttons: [
            { action: 'yes', label: 'Yes', default: true, callback: (e, b) => ({ choice: 'yes', mode: modeOf(e, b) }) },
            { action: 'no', label: 'No', callback: (e, b) => ({ choice: 'no', mode: modeOf(e, b) }) },
            { action: 'cancel', label: 'Cancel', callback: () => ({ choice: 'cancel', mode: 'normal' }) }
        ],
        rejectClose: false
    });
    return res ?? { choice: 'cancel', mode: 'normal' };
}

// Adds a situational advantage / disadvantage to a dnd5e d20 roll configuration.
function applyAdvantageMode(config, mode) {
    if (mode !== 'advantage' && mode !== 'disadvantage') return config;
    config.rolls = config.rolls?.length ? config.rolls : [{ options: {} }];
    config.rolls[0].options ??= {};
    config.rolls[0].options[mode] = true;
    return config;
}

function getGroupingKey() {
    return null;
}

function newCombatantEntryOptions(wrapped, ...args) {
    const res = wrapped(...args);
    res.push(
        {
            name: 'Hide Initiative',
            icon: '<i class="fa-solid fa-eye-slash"></i>',
            condition: li => {
                if (!game.settings.get(moduleID, 'enableHideInitiative')) return false;

                const combatant = game.combat.combatants.get(li.dataset.combatantId);
                if (!game.user.isGM || combatant.hasPlayerOwner) return false;

                return combatant.getFlag(moduleID, 'initiativeRevealed');
            },
            callback: li => {
                const combatant = game.combat.combatants.get(li.dataset.combatantId);
                combatant[moduleID] = true;
                combatant.setFlag(moduleID, 'initiativeRevealed', false);
            }
        },
        {
            name: 'Show Initiative',
            icon: '<i class="fa-solid fa-eye"></i>',
            condition: li => {
                if (!game.settings.get(moduleID, 'enableHideInitiative')) return false;

                const combatant = game.combat.combatants.get(li.dataset.combatantId);
                if (!game.user.isGM || combatant.hasPlayerOwner) return false;

                return !combatant.getFlag(moduleID, 'initiativeRevealed');
            },
            callback: li => {
                const combatant = game.combat.combatants.get(li.dataset.combatantId);
                combatant[moduleID] = true;
                combatant.setFlag(moduleID, 'initiativeRevealed', true);
            }
        },
        {
            name: 'Set Current Combatant',
            icon: '<i class="fa-solid fa-arrow-right"></i>',
            condition: li => {
                if (!game.settings.get(moduleID, 'enableHideInitiative')) return false;

                const combatant = game.combat.combatants.get(li.dataset.combatantId);
                if (!game.user.isGM || game.combat.combatant === combatant) return false;

                return true;
            },
            callback: li => {
                const combatant = game.combat.combatants.get(li.dataset.combatantId);
                const turn = game.combat.turns.indexOf(combatant);
                game.combat.update({ turn });
            }
        }
    );

    return res;
}


/* ------------------------------------------------------------------ */
/*  Pre-planned movement                                               */
/* ------------------------------------------------------------------ */
/*
 * While a round is in the declaring phase, dragging a token you own does not move it. The drop spot is
 * recorded as a waypoint on the token (flag "plan") and shown to everybody as a grey ghost, joined by a
 * line with the distance. Right-click a ghost to remove it. When that creature's turn starts, its owner is
 * asked whether to play out the planned path or move freely.
 */

let planBypass = false;       // true while the module itself is moving a token
let planLayer = null;         // PIXI container holding the ghosts
const GHOST_ALPHA = 0.45;

function planningActive(tokenDoc) {
    const combat = game.combat;
    if (!combat?.started || phaseOf(combat) !== 'declare') return false;
    if (!game.settings.get(moduleID, 'preplanMovement')) return false;
    return !!combat.combatants.find(c => c.tokenId === tokenDoc.id);
}

Hooks.on('preUpdateToken', (tokenDoc, changes, options, userId) => {
    if (planBypass || userId !== game.user.id) return;
    if (!('x' in changes || 'y' in changes)) return;
    if (!tokenDoc.isOwner || !planningActive(tokenDoc)) return;

    const plan = foundry.utils.deepClone(tokenDoc.getFlag(moduleID, 'plan') ?? { userId: game.user.id, points: [] });
    plan.userId = game.user.id;
    plan.points.push({ x: changes.x ?? tokenDoc.x, y: changes.y ?? tokenDoc.y });
    tokenDoc.setFlag(moduleID, 'plan', plan);
    return false; // the token itself stays where it is
});

Hooks.on('canvasReady', () => drawPlans());
Hooks.on('updateToken', (tokenDoc, changes) => {
    if (foundry.utils.hasProperty(changes, `flags.${moduleID}`) || 'hidden' in changes) drawPlans();
});
Hooks.on('deleteToken', () => drawPlans());
Hooks.on('canvasTearDown', () => { planLayer = null; });

async function drawPlans() {
    if (!canvas?.ready) return;
    if (!planLayer || planLayer.destroyed) {
        planLayer = new PIXI.Container();
        planLayer.eventMode = 'passive';
        canvas.interface.addChild(planLayer);
    }
    planLayer.removeChildren().forEach(c => c.destroy({ children: true }));

    const size = canvas.grid.size;
    for (const token of canvas.tokens.placeables) {
        const doc = token.document;
        const plan = doc.getFlag(moduleID, 'plan');
        if (!plan?.points?.length) continue;
        if (doc.hidden && !game.user.isGM) continue;

        const w = doc.width * size, h = doc.height * size;
        const centre = p => ({ x: p.x + w / 2, y: p.y + h / 2 });

        // The path, from the real token through each planned spot.
        const line = new PIXI.Graphics();
        const route = [{ x: doc.x, y: doc.y }, ...plan.points];
        line.lineStyle(3, 0xffffff, 0.7);
        route.forEach((p, i) => { const c = centre(p); if (i === 0) line.moveTo(c.x, c.y); else line.lineTo(c.x, c.y); });
        planLayer.addChild(line);

        let texture = null;
        try { texture = await foundry.canvas.loadTexture(doc.texture.src); } catch { /* ghost falls back to a plain disc */ }

        plan.points.forEach((p, index) => {
            const ghost = new PIXI.Container();
            ghost.position.set(p.x, p.y);
            ghost.alpha = GHOST_ALPHA;
            let body;
            if (texture) {
                body = new PIXI.Sprite(texture);
                body.width = w; body.height = h;
                const grey = new PIXI.ColorMatrixFilter();
                grey.desaturate();
                body.filters = [grey];
            } else {
                body = new PIXI.Graphics().beginFill(0x888888).drawCircle(w / 2, h / 2, Math.min(w, h) / 2).endFill();
            }
            ghost.addChild(body);

            // Total distance travelled so far, shown on the ghost.
            let distance = '';
            try {
                const measured = canvas.grid.measurePath(route.slice(0, index + 2).map(pt => ({ x: pt.x, y: pt.y })));
                distance = `${Math.round(measured.distance * 10) / 10} ${canvas.grid.units ?? ''}`.trim();
            } catch { /* distance label is optional */ }
            if (distance) {
                const label = new PIXI.Text(distance, { fontSize: 22, fill: 0xffffff, stroke: 0x000000, strokeThickness: 4 });
                label.anchor.set(0.5, 1);
                label.position.set(w / 2, h);
                ghost.addChild(label);
            }

            if (doc.isOwner) { // right-click removes this ghost
                ghost.eventMode = 'static';
                ghost.cursor = 'pointer';
                ghost.hitArea = new PIXI.Rectangle(0, 0, w, h);
                ghost.on('rightdown', event => {
                    event.stopPropagation();
                    const points = foundry.utils.deepClone(plan.points);
                    points.splice(index, 1);
                    if (points.length) doc.setFlag(moduleID, 'plan', { ...plan, points });
                    else doc.unsetFlag(moduleID, 'plan');
                });
            }
            planLayer.addChild(ghost);
        });
    }
}

// On the creature's turn: play the plan, or move freely.
async function promptPlannedMove(combatant) {
    const tokenDoc = combatant.token;
    const plan = tokenDoc?.getFlag(moduleID, 'plan');
    if (!plan?.points?.length || plan.userId !== game.user.id) return;

    const choice = await foundry.applications.api.DialogV2.wait({
        window: { title: `${combatant.name}'s turn: planned movement` },
        content: '<p>You planned a path during the declaration round. Use it now, or move somewhere else?</p>',
        buttons: [
            { action: 'plan', label: 'Use planned path', default: true },
            { action: 'free', label: 'Move elsewhere' }
        ],
        rejectClose: false
    });

    await tokenDoc.unsetFlag(moduleID, 'plan');
    if (choice !== 'plan') return;

    planBypass = true;
    try {
        const waypoints = plan.points.map(p => ({ x: p.x, y: p.y }));
        if (typeof tokenDoc.move === 'function') {
            try {
                await tokenDoc.move(waypoints, { method: 'api', showRuler: true });
                return;
            } catch (err) {
                console.warn(`${moduleID} | TokenDocument#move failed, moving step by step instead`, err);
            }
        }
        for (const p of waypoints) await tokenDoc.update({ x: p.x, y: p.y }, { animate: true });
    } finally {
        planBypass = false;
    }
}
