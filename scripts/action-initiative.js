const moduleID = 'action-initiative';

const lg = x => console.log(x);

// What features (scripts/features/) may use. Features load after this file and read it when they need it.
const api = globalThis.ActionInitiativeAPI = {
    moduleID,
    afterAttack: [],        // async functions run after a stored attack is rolled on its turn: fn({ combatant, entry, activity, roll, cardId, notes })
    handleSave: null,       // async function(combatant, entry): return true when a feature resolved a forced save itself
    socketFns: {}           // name -> function, registered with socketlib so features can call other users
};

let timerInterval;
let socket;


/* Midi QOL: it replaces the attack activity class and runs its own workflow. When it is active the module defers
 * the whole use of an action to the creature's turn (see "Midi QOL mode" below) instead of splitting out the attack roll. */
const midiActive = () => !!game.modules.get('midi-qol')?.active;

let rollWrapperTargets = [];
function registerRollWrappers() {
    const add = (target, fn, type) => {
        libWrapper.register(moduleID, target, fn, type);
        rollWrapperTargets.push(target);
    };
    // Every activity type except Cast and Forward (they hand over to another activity, which prompts itself).
    for (const type of Object.keys(CONFIG.DND5E.activityTypes)) {
        if (['cast', 'forward'].includes(type)) continue;
        add(`CONFIG.DND5E.activityTypes.${type}.documentClass.prototype.use`, useActivity, 'MIXED');
    }
    add('CONFIG.DND5E.activityTypes.attack.documentClass.prototype.rollAttack', rollAttack, 'MIXED');
    add('CONFIG.DND5E.activityTypes.attack.documentClass.prototype.rollDamage', gateDamage, 'MIXED');
    // Skills, tools, ability checks and saving throws.
    for (const fn of ['rollSkill', 'rollToolCheck', 'rollAbilityCheck', 'rollSavingThrow']) {
        add(`CONFIG.Actor.documentClass.prototype.${fn}`, makeRollWrapper(fn), 'MIXED');
    }
}

Hooks.once('init', () => {
    Object.assign(api, { setCardFlag, focusChat, getCombatantFor, midiActive, promptSave, initiativeGroupInfo });
    libWrapper.register(moduleID, 'CONFIG.Combat.documentClass.prototype._sortCombatants', newSortCombatants, 'OVERRIDE');
    libWrapper.register(moduleID, 'CONFIG.Token.objectClass.prototype._drawEffects', drawTargets, 'WRAPPER');
    registerRollWrappers();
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

    game.settings.register(moduleID, 'stopPlannedMoves', {
        name: 'Stop planned moves at creatures on the other side',
        hint: 'A move can be planned through any creature, but when the planned path is played on the creature\'s turn it stops in front of a creature with a different disposition (a hostile, neutral or secret creature for a friendly one, and the other way round). If the attack target is then out of reach, the player is asked to pick a new target.',
        scope: 'world',
        config: true,
        type: Boolean,
        default: true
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

    game.settings.register(moduleID, 'showDescriptions', {
        name: 'Show Action Descriptions in Chat',
        hint: 'Open the description on action chat cards, and fill it in from the item if the card has none. This setting applies to your own computer only.',
        scope: 'client',
        config: true,
        type: Boolean,
        default: true,
        onChange: () => ui.chat?.render?.()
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
    socket.register('roundStartedByPlayer', roundStartedByPlayer);
    socket.register('setCardFlag', setCardFlag);
    socket.register('promptSave', promptSave);
    for (const [name, fn] of Object.entries(api.socketFns)) socket.register(name, fn);
    api.socket = socket;
});

// While declaring, owners may drag their tokens even when another module (such as Monk's TokenBar, "Combat Turn"
// movement) only lets the current creature move. The drop spot becomes a planned waypoint (see "Pre-planned movement").
// Registered at "ready" so this wrapper is the outermost one and has the last word.
Hooks.once('ready', () => {
    try {
        libWrapper.register(moduleID, 'foundry.canvas.placeables.Token.prototype._canDrag', function (wrapped, ...args) {
            const allowed = wrapped(...args);
            if (allowed) return allowed;
            const planning = this.document?.isOwner && planningActive(this.document);
            if (planning) console.log(`${moduleID} | allowing ${this.name} to be dragged for planning`);
            return planning ? true : allowed;
        }, 'WRAPPER');
    } catch (err) {
        console.warn(`${moduleID} | could not register the drag exception for planning`, err);
    }
});

// The dnd5e setting "Movement Automation: full" stops tokens at creatures that block them, and it treats a planned
// path like a real move. While a creature's owner is planning (declaring phase), those checks are skipped, so a plan
// can pass through anyone. The real move on the creature's turn is still checked (see "playPlannedMove").
Hooks.once('ready', () => {
    const planningToken = token => !!token?.document?.isOwner && planningActive(token.document);
    const wrap = (name, fn) => {
        try { libWrapper.register(moduleID, `CONFIG.Token.objectClass.prototype.${name}`, fn, 'WRAPPER'); }
        catch (err) { console.warn(`${moduleID} | could not wrap ${name} for planning past creatures`, err); }
    };
    wrap('constrainMovementPath', function (wrapped, waypoints, options = {}) {
        return wrapped(waypoints, planningToken(this) ? { ...options, ignoreTokens: true } : options);
    });
    wrap('findMovementPath', function (wrapped, waypoints, options) {
        if (!planningToken(this)) return wrapped(waypoints, options);
        // Skip the system's version (which stops in front of blocking creatures) and use Foundry's own.
        const base = Object.getPrototypeOf(CONFIG.Token.objectClass.prototype);
        return base.findMovementPath.call(this, waypoints, options);
    });
    wrap('_getDragConstrainOptions', function (wrapped, ...args) {
        const options = wrapped(...args);
        return planningToken(this) ? { ...options, ignoreTokens: true } : options;
    });
});

Hooks.once('ready', () => {
    if (game.settings.get(moduleID, 'timerStartTime')) startTimer();
    if (midiActive()) {
        // Midi swaps in its own activity classes while loading, so hook onto the final ones, outside Midi's.
        for (const target of rollWrapperTargets) {
            try { libWrapper.unregister(moduleID, target); } catch { /* not registered */ }
        }
        rollWrapperTargets = [];
        registerRollWrappers();
        console.log(`${moduleID} | Midi QOL detected: using Midi mode (the whole action is saved until the creature's turn)`);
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

        // The picture is always shown. Players don't learn an NPC's name until its first turn in this combat
        // (a creature that joins late stays a mystery until it has had a turn).
        if (!game.user.isGM && !combatant.hasPlayerOwner && !combatant.isOwner && !combatant.getFlag(moduleID, 'introduced')) {
            const nameEl = combatantLi.querySelector('.token-name strong, .token-name .name, .token-name');
            if (nameEl) nameEl.innerText = 'Unknown creature';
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

            // The total is a mystery to everybody, GM included, until the creature's turn comes. Then it shows.
            if (acted) {
                initiativeDiv.innerText = newText;
                initiativeDiv.title = 'Initiative';
            } else {
                initiativeDiv.innerText = '?';
                initiativeDiv.title = 'Initiative is hidden until the creature\'s turn';
            }


            initiativeDiv.addEventListener('click', ev => {
                ev.preventDefault();
                ev.stopPropagation();
                const combatantID = ev.target.closest('li.combatant').dataset.combatantId;
                const combatant = game.combat.combatants.get(combatantID);
                if (!combatant) return;

                const chatMessageID = combatant.getFlag(moduleID, 'chatMessageID');
                const chatMessageEl = ui.chat.element.querySelector(`li[data-message-id="${chatMessageID}"]`);
                if (chatMessageEl) {
                    openChatTab();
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

// Hovering a token outlines the tokens it is targeting. (Drawn here, not with Foundry's private
// _drawTarget, which no longer exists in V14.)
let hoverRings = [];
Hooks.on('hoverToken', (token, hoverIn) => {
    for (const ring of hoverRings) ring.destroy();
    hoverRings = [];
    if (!hoverIn) return;

    const targets = token.document.getFlag(moduleID, 'targets') || [];
    for (const targetUuid of targets) {
        const target = fromUuidSync(targetUuid)?.object;
        if (!target) continue;

        const radius = Math.max(target.document.width, target.document.height) * canvas.grid.size / 2;
        const ring = new PIXI.Graphics();
        ring.lineStyle(4, 0x000000, 0.9);
        ring.drawCircle(target.center.x, target.center.y, radius);
        canvas.interface.addChild(ring);
        hoverRings.push(ring);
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


// Foundry's combatRound hook only fires on the client that advanced the round. When a player ends the last turn, that
// is the player's client, so the GM's client (which does the resetting) never heard about the new round. The player's
// client therefore asks the GM's client to do it.
async function onRoundStart(combat) {
    decisions.clear();
    ui.combat.render();

    if (game.user === game.users.find(u => u.isGM && u.active)) return resetForNewRound(combat);
    if (!game.user.isGM && socket) await socket.executeAsGM('roundStartedByPlayer', combat.id);
}

async function roundStartedByPlayer(combatId) {
    const combat = game.combats.get(combatId);
    if (!combat) return;
    await new Promise(resolve => setTimeout(resolve, 400)); // let the round change itself finish first
    decisions.clear();
    await resetForNewRound(combat);
}

async function resetForNewRound(combat) {
    {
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
            if (c.getFlag(moduleID, 'deferred')) promises.push(c.unsetFlag(moduleID, 'deferred'));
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
    const t0 = performance.now();
    // End-of-turn effect rules for the creature whose turn is ending.
    if (phaseOf(this) === 'active' && this.combatant) {
        try { await api.turnRules?.end(this.id, this.combatant.id); }
        catch (err) { console.error(`${moduleID} | end-of-turn rules failed`, err); }
    }
    if (phaseOf(this) === 'active') {
        if (game.user.isGM) await promoteNext(this.id);
        else if (socket) await socket.executeAsGM('promoteNext', this.id);
    }
    const t1 = performance.now();
    const result = await wrapped(...args);
    console.log(`${moduleID} | next turn timing: moving the next creature up ${Math.round(t1 - t0)} ms, then Foundry's turn change ${Math.round(performance.now() - t1)} ms`);
    return result;
}

/* Chat: while declaring, a creature's rolls and cards are whispered to the GM (and the roller). */
Hooks.on('preCreateChatMessage', message => {
    const combat = game.combat;
    if (!combat?.started || phaseOf(combat) !== 'declare') return;
    if (message.whisper?.length) return;
    if (!(message.rolls?.length || (message.type && message.type !== 'base'))) return;

    const actorId = message.speaker?.actor;
    // Match the exact token first, so several tokens of one monster are kept apart.
    const tokenId = message.speaker?.token;
    const combatant = (tokenId ? combat.combatants.find(c => c.tokenId === tokenId) : null)
        ?? (actorId ? combat.combatants.find(c => c.actorId === actorId) : null);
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
    // First turn in this combat: players may now learn the creature's name.
    const t0 = performance.now();
    const jobs = [];
    if (!combatant.getFlag(moduleID, 'introduced')) jobs.push(combatant.setFlag(moduleID, 'introduced', true));
    const hidden = game.messages.filter(m => m.getFlag(moduleID, 'hiddenFor') === combatant.id);
    if (hidden.length) { // one batch update instead of one per message
        jobs.push(ChatMessage.updateDocuments(hidden.map(m => ({ _id: m.id, whisper: [], [`flags.${moduleID}.-=hiddenFor`]: null }))));
    }
    // Bring this creature's cards to the bottom of the chat, as the tracker brings the current turn to the top, so
    // the chat reads turn by turn. The creature's declared cards get a new time stamp, in order.
    const ids = [...new Set([...getDeferred(combatant).map(e => e.messageId), combatant.getFlag(moduleID, 'chatMessageID')]
        .filter(id => id && game.messages.has(id)))];
    if (ids.length) {
        const now = Date.now();
        const hasSort = !!foundry.documents.ChatMessage.schema?.fields?.sort;
        const top = hasSort ? Math.max(0, ...game.messages.map(m => m.sort ?? 0)) : 0;
        jobs.push(ChatMessage.updateDocuments(ids.map((id, i) => ({ _id: id, timestamp: now + i, ...(hasSort ? { sort: top + 1 + i } : {}) }))));
    }
    await Promise.all(jobs);
    console.log(`${moduleID} | revealing ${combatant.name}'s messages took ${Math.round(performance.now() - t0)} ms`);
    if (hidden.length) focusChat(hidden[hidden.length - 1].id);
}

// Put the chat's cards in time stamp order on this screen when a card has been moved, and stay at the bottom.
let resortTimer = null;
Hooks.on('updateChatMessage', (message, changes) => {
    if (!('timestamp' in changes) && !('sort' in changes)) return;
    clearTimeout(resortTimer);
    resortTimer = setTimeout(() => {
        const log = ui.chat?.element?.querySelector?.('.chat-log, ol.chat-log, [data-application-part="log"] .chat-log');
        if (!log) return;
        const key = li => { const m = game.messages.get(li.dataset.messageId); return m ? [m.timestamp, m.sort ?? 0] : [Infinity, 0]; };
        const items = [...log.querySelectorAll(':scope > li[data-message-id]')];
        items.sort((a, b) => { const [ta, sa] = key(a), [tb, sb] = key(b); return (ta - tb) || (sa - sb); });
        items.forEach(li => log.append(li));
        const scroller = log.closest('.chat-scroll, [data-application-part="log"]') ?? log.parentElement;
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
    }, 250);
});

async function drawTargets(wrapped) {
    await wrapped();
    if (typeof this._drawEffect !== 'function') return; // not available in this Foundry version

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
 * While a round is in the declaring phase, an Action or Bonus Action (item, feature, spell, skill, tool,
 * ability check or saving throw) first asks "Update Initiative?". On Yes:
 *   - an initiative d20 is rolled quietly (no chat message), tied to the action's ability score, or a
 *     flat d20 with none, and sets the creature's place in initiative;
 *   - the initiative result is written into the action's own chat card;
 *   - the action's real d20 (the attack, skill, tool, check or save) is stored, and rolled on the
 *     creature's turn, where the player picks System default / Normal / Advantage / Disadvantage.
 * Initiative is stored as group.total: 3 = support / non-damaging, 2 = ranged or spell damage, 1 = melee.
 * Reactions (and anything that is not an Action or Bonus Action) never prompt.
 */

// Attack decisions made when an activity was used, waiting for its attack roll: activity uuid -> 'yes' | 'no'
const decisions = new Map();
// Set while a wrapped action is running, so one action never prompts twice.
let declaring = false;
// True while stored rolls are being played on their owner's turn.
let deferredRun = false;
// The roll-mode override chosen on the turn prompt ('normal' | 'advantage' | 'disadvantage'), or null.
let advOverride = null;

const isDeclaring = combat => !!combat && phaseOf(combat) === 'declare';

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

/* ---- Stored (deferred) rolls ---- */

const getDeferred = combatant => combatant.getFlag(moduleID, 'deferred') ?? [];

async function addDeferred(combatant, entry) {
    const list = [...getDeferred(combatant), { id: foundry.utils.randomID(), ...entry }];
    return combatant.setFlag(moduleID, 'deferred', list);
}

/* ---- Declaring ---- */

// The attack roll made when an attack is declared. It stays secret: its total is the creature's initiative, and the
// same roll is revealed and used on the creature's turn.
const hiddenRolls = new Map(); // activity uuid -> { total, formula, mode, crit, fumble }
async function rollHiddenAttack(activity) {
    const was = deferredRun;
    deferredRun = true; // lets the roll through the wrapper below
    try {
        const rolls = await activity.rollAttack({}, { configure: false }, { create: false });
        const roll = rolls?.[0];
        if (!roll) { hiddenRolls.delete(activity.uuid); return null; }
        const data = {
            total: roll.total, formula: roll.formula,
            mode: roll.hasAdvantage ? 'advantage' : roll.hasDisadvantage ? 'disadvantage' : 'normal',
            crit: !!roll.isCritical, fumble: !!roll.isFumble,
            natural: roll.d20?.total ?? roll.terms?.[0]?.total
        };
        hiddenRolls.set(activity.uuid, data);
        return data;
    } finally {
        deferredRun = was;
    }
}

// What the creature's initiative feats add on top of a roll: Alert, Remarkable Athlete or Jack of All Trades (flat),
// and advantage or disadvantage on initiative.
// The initiative's own ability modifier (e.g. Dexterity) is left out because the roll being used already has its
// own modifier.
function initiativeExtras(actor) {
    const init = actor?.system?.attributes?.init;
    if (!init) return { bonus: 0, mode: 0, minDie: 0 };
    // Feats only: Alert's flat +5 (2014 rules), and the proficiency part (Alert in the 2024 rules, Jack of All Trades,
    // Remarkable Athlete). Not counted: the sheet's own initiative bonus, ability check bonuses, condition penalties.
    let bonus = 0;
    if (actor.flags?.dnd5e?.initiativeAlert && globalThis.dnd5e?.settings?.rulesVersion === 'legacy') bonus += 5;
    if (Number.isNumeric(init.prof?.term)) bonus += Number(init.prof.flat) || 0;
    const mode = Math.sign(Number(init.roll?.mode) || 0);

    // Grim Hollow (5.5E) features, found by name on the creature: these are not coded as initiative bonuses in Foundry.
    const has = names => actor.items.some(i => i.type === 'feat' && names.includes(i.name.trim().toLowerCase()));
    const abilityMod = key => Number(actor.system.abilities?.[key]?.mod) || 0;
    const profBonus = Number(actor.system.attributes?.prof) || 0;
    const profAlready = Number.isNumeric(init.prof?.term) && Number(init.prof.flat) > 0; // Foundry already adds it
    if (has(['quick initiative']) && !profAlready) bonus += profBonus;       // add your proficiency bonus
    if (has(["ambusher's advantage"])) bonus += abilityMod('int');          // add your Intelligence modifier
    if (has(['sixth sense'])) bonus += abilityMod('cha');                   // add your Charisma modifier
    // "Treat a roll of 9 or lower as 10": Focused Initiative (Quick Initiative taken twice) and Ready for Action.
    const minDie = has(['focused initiative', 'ready for action']) ? 10 : 0;
    return { bonus: Number.isFinite(bonus) ? bonus : 0, mode, minDie };
}

// The bonus and advantage applied to a roll that is already made (the secret attack roll). The attack itself is left
// untouched; only the initiative number changes. Returns the adjusted total.
async function applyInitiativeExtras(actor, total, natural) {
    const { bonus, mode, minDie } = initiativeExtras(actor);
    let delta = 0;
    let die = natural;
    if (mode && Number.isFinite(natural)) {
        const second = new Roll('1d20');
        await second.evaluate();
        die = mode > 0 ? Math.max(natural, second.total) : Math.min(natural, second.total);
        delta = die - natural;
    }
    if (minDie && Number.isFinite(die) && die < minDie) delta += minDie - die; // treat a low die as the minimum
    return { total: total + bonus + delta, bonus, mode, delta };
}

// A quiet d20 (no chat message): ability modifier if there is one, otherwise a flat d20. Includes the creature's
// initiative bonus and advantage.
async function rollInitiativeD20(actor, abilityKey) {
    const mod = abilityKey ? actor.system.abilities?.[abilityKey]?.mod : undefined;
    const hasMod = Number.isFinite(mod);
    // Condition penalties (and, for attacks, Bless and the like) are already inside an attack roll, so they are only
    // added here, to the d20 used when the action has no attack roll.
    const { bonus: feats, mode, minDie } = initiativeExtras(actor);
    const bonus = feats + (Number(actor.conditionRollReduction) || 0);
    const die = mode > 0 ? '2d20kh' : mode < 0 ? '2d20kl' : '1d20';
    const roll = new Roll(die + (hasMod ? ' + @mod' : '') + (bonus ? ' + @bonus' : ''), { mod, bonus });
    await roll.evaluate();
    let total = roll.total;
    const kept = roll.dice?.[0]?.results?.find(x => x.active)?.result;
    if (minDie && Number.isFinite(kept) && kept < minDie) total += minDie - kept; // treat a low die as the minimum
    const label = hasMod ? (CONFIG.DND5E.abilities[abilityKey]?.label ?? abilityKey) : 'flat d20';
    return { total, formula: roll.formula, label };
}

// Roll initiative for an activity and write it into the activity's chat card.
async function declareActivity(activity, combatant, cardId) {
    const abilityKey = activity.ability || activity.item?.abilityMod || null;
    // An attack's initiative IS its attack roll (rolled in secret, shown on the creature's turn).
    const hidden = activity.type === 'attack' ? hiddenRolls.get(activity.uuid) : null;
    let init;
    if (hidden) {
        const x = await applyInitiativeExtras(activity.actor, hidden.total, hidden.natural);
        init = { total: x.total, formula: hidden.formula, label: 'attack roll' };
        if (x.bonus || x.mode) console.log(`${moduleID} | initiative feats for ${combatant.name}: bonus ${x.bonus}, ${x.mode > 0 ? 'advantage' : x.mode < 0 ? 'disadvantage' : 'no advantage'} (${x.delta >= 0 ? '+' : ''}${x.delta} from the second d20)`);
    } else {
        init = await rollInitiativeD20(activity.actor, abilityKey);
    }
    const group = activityGroup(activity);
    console.log(`${moduleID} | declared ${activity.item?.name} for ${combatant.name}: initiative ${init.total} comes from ${hidden ? 'the secret attack roll' : 'a separate d20'} (${init.formula})`);
    await setInitiative(combatant, group, init.total, cardId);
    if (cardId) await setCardFlag(cardId, 'initiative', init);

    // An effect that forces a saving throw: the targets are asked to roll it on this creature's turn.
    if (activity.type === 'save') {
        await addDeferred(combatant, {
            type: 'save', userId: game.user.id, activityUuid: activity.uuid, messageId: cardId ?? null,
            targets: [...game.user.targets].map(t => t.document.uuid)
        });
    }
}

/* ---- Actions played live during the creature's own turn ---- */

// The combatant, if this actor is the creature whose turn it is right now in the playing phase of a round.
function liveTurnCombatant(actor) {
    const combatant = getCombatantFor(actor);
    const combat = game.combat;
    if (!combatant || !combat?.started || isDeclaring(combat)) return null;
    return combat.combatant?.id === combatant.id ? combatant : null;
}

// An attack made on the creature's own turn (a second attack, a bonus action, ...). It is resolved straight away with
// the same automation as the declared attack: the result goes into the card, the reaction window opens, damage is
// applied. No Yes / No question: the creature has already acted in the initiative order.
async function liveAttack(wrapped, combatant, config, dialog, message) {
    const activity = this;
    const cardId = message?.data?.system?.origin ?? config.event?.target?.closest?.('[data-message-id]')?.dataset?.messageId ?? null;
    if (!cardId || !game.messages.has(cardId)) return wrapped(config, dialog, message);

    message.create = false; // the result goes into the action's own card
    const rolls = await wrapped(config, dialog, message);
    const roll = rolls?.[0];
    if (!roll) return rolls;
    console.log(`${moduleID} | live attack by ${combatant.name} (${activity.item?.name}): ${roll.total}`);

    const targets = [...game.user.targets].map(t => t.document.uuid);
    const hasDamage = (activity.damage?.parts?.length ?? 0) > 0 || !!activity.item?.system?.properties?.has?.('amm');
    await setCardFlag(cardId, 'pendingAttack', { creature: combatant.name, activityUuid: activity.uuid, hasDamage });
    await setCardFlag(cardId, 'attack', {
        total: roll.total,
        formula: roll.formula,
        mode: roll.hasAdvantage ? 'advantage' : roll.hasDisadvantage ? 'disadvantage' : 'normal',
        crit: !!roll.isCritical,
        fumble: !!roll.isFumble,
        note: ''
    });
    // Resolve after dnd5e has finished its own roll flow, so nothing is held up.
    const entry = { type: 'attack', activityUuid: activity.uuid, messageId: cardId, originalTargets: targets, targets };
    setTimeout(async () => {
        for (const fn of api.afterAttack) {
            try { await fn({ combatant, entry, activity, roll, cardId, notes: [] }); }
            catch (err) { console.error(`${moduleID} | a feature failed after the attack`, err); }
        }
    }, 0);
    return rolls;
}

// A save-forcing action used on the creature's own turn: the targets roll straight away.
async function liveSave(combatant, activity, messageId) {
    const entry = { type: 'save', activityUuid: activity.uuid, messageId: messageId ?? null, targets: [...game.user.targets].map(t => t.document.uuid) };
    try {
        let handled = false;
        if (api.handleSave) handled = await api.handleSave(combatant, entry);
        if (!handled) await requestSaves(combatant, entry);
    } catch (err) {
        console.error(`${moduleID} | could not resolve the save`, err);
    }
}

async function useActivity(wrapped, ...args) {
    const activity = this;
    const combatant = getCombatantFor(activity.actor);
    if (!declaring && !deferredRun && activity.type === 'save' && !midiActive()) {
        const live = liveTurnCombatant(activity.actor);
        if (live) {
            const results = await wrapped(...args);
            if (results) liveSave(live, activity, results.message?.id);
            return results;
        }
    }
    if (declaring || !combatant || !isDeclaring(game.combat) || !activationDeclares(activity)) return wrapped(...args);

    const choice = await updateInitiativeConfirmationDialog();
    console.log(`${moduleID} | use ${activity.item?.name} (${activity.type}): answered "${choice}"`);
    if (choice === 'cancel') return;

    // Midi QOL runs its own workflow (targeting, attack, damage, saves, effects), so the whole action waits.
    if (choice === 'yes' && midiActive()) return declareForMidi(activity, combatant);

    // dnd5e starts the attack roll from inside use(), so the decision must be recorded first.
    if (activity.type === 'attack') decisions.set(activity.uuid, choice);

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

    console.log(`${moduleID} | use finished for ${activity.item?.name}: card id =`, results.message?.id ?? '(none)');
    if (choice === 'yes') await declareActivity(activity, combatant, results.message?.id);
    return results;
}

/* ---- Midi QOL mode ---- */

// Yes was chosen while Midi QOL is running: roll initiative, post a card with the results hidden, and keep the
// whole use of the action for the creature's turn, when Midi plays it in full.
async function declareForMidi(activity, combatant) {
    const abilityKey = activity.ability || activity.item?.abilityMod || null;
    const init = await rollInitiativeD20(activity.actor, abilityKey);
    const group = activityGroup(activity);

    const item = activity.item;
    const content = `<div style="display:flex;gap:8px;align-items:center;">
        <img src="${item.img}" width="36" height="36" style="border:none;">
        <div><strong>${item.name}</strong><br><em>${combatant.name} declares this action</em></div></div>`;
    const card = await ChatMessage.create({
        content,
        speaker: ChatMessage.getSpeaker({ actor: activity.actor, token: combatant.token }),
        flags: {
            [moduleID]: {
                initiative: init,
                pendingAttack: { creature: combatant.name, hasDamage: activity.type === 'attack' || (activity.damage?.parts?.length ?? 0) > 0, activityUuid: activity.uuid }
            }
        }
    });

    await setInitiative(combatant, group, init.total, card?.id);
    const entry = {
        type: 'use', userId: game.user.id, activityUuid: activity.uuid, messageId: card?.id ?? null,
        targets: [...game.user.targets].map(t => t.document.uuid)
    };
    Hooks.callAll('actionInitiative.deferAttack', entry, { activity, combatant });
    await addDeferred(combatant, entry);
    if (card?.id) focusChat(card.id);
    return undefined;
}

// Declared attacks are stored for the creature's turn. Any other attack roll goes out with no roll window.
async function rollAttack(wrapped, config = {}, dialog = {}, message = {}) {
    const activity = this;
    if (midiActive()) return wrapped(config, dialog, message); // Midi runs the whole attack itself
    const liveCombatant = deferredRun ? null : liveTurnCombatant(activity.actor);
    if (liveCombatant && api.afterAttack.length) return liveAttack.call(this, wrapped, liveCombatant, config, dialog, message);
    const combatant = getCombatantFor(activity.actor);
    const passReason = deferredRun ? 'stored roll'
        : !combatant ? 'not in combat'
        : !isDeclaring(game.combat) ? 'round is not in the declaring phase'
        : !activationDeclares(activity) ? `activation is "${activity.activation?.type}"` : null;
    console.log(`${moduleID} | rollAttack for ${activity.item?.name}:`, passReason ? `passing through (${passReason})` : 'handling it');
    if (passReason) return wrapped(config, dialog, message);

    const cardId = message?.data?.system?.origin
        ?? config.event?.target?.closest?.('[data-message-id]')?.dataset?.messageId ?? null;

    console.log(`${moduleID} | rollAttack card id for ${activity.item?.name}:`, cardId ?? '(none found)');
    let choice = decisions.get(activity.uuid);
    decisions.delete(activity.uuid);
    let rolledHere = false;
    if (!choice) { // attack button clicked directly: ask now
        choice = await updateInitiativeConfirmationDialog();
        if (choice === 'cancel') return;
        if (choice === 'yes') {
            await rollHiddenAttack(activity); // the initiative is made from this roll
            rolledHere = true;
            await declareActivity(activity, combatant, cardId);
        }
    }

    if (choice === 'yes') {
        if (!rolledHere) await rollHiddenAttack(activity);
        const entry = { type: 'attack', userId: game.user.id, activityUuid: activity.uuid, messageId: cardId, attackRoll: hiddenRolls.get(activity.uuid) ?? null };
        Hooks.callAll('actionInitiative.deferAttack', entry, { activity, combatant }); // extension point: features may add data
        await addDeferred(combatant, entry);
        // Show the attack and damage rows on the card as "???" until the creature's turn.
        if (cardId) {
            await setCardFlag(cardId, 'pendingAttack', {
                creature: combatant.name,
                activityUuid: activity.uuid,
                hasDamage: (activity.damage?.parts?.length ?? 0) > 0 || !!activity.item?.system?.properties?.has?.('amm')
            });
        }
        return null;
    }
    // Answered No: roll now, with no roll window, and put the result in the action's card.
    dialog.configure = false;
    if (cardId && game.messages.has(cardId)) {
        message.create = false; // no separate attack message
        const rolls = await wrapped(config, dialog, message);
        const roll = rolls?.[0];
        if (roll) {
            await setCardFlag(cardId, 'attack', {
                total: roll.total,
                formula: roll.formula,
                mode: roll.hasAdvantage ? 'advantage' : roll.hasDisadvantage ? 'disadvantage' : 'normal',
                crit: !!roll.isCritical,
                fumble: !!roll.isFumble
            });
        }
        return rolls;
    }
    return wrapped(config, dialog, message);
}

// Skills, tools, ability checks and saving throws. One wrapper per roll type so we know what to store.
function makeRollWrapper(fn) {
    return async function rollWithDeclaration(wrapped, config = {}, dialog = {}, message = {}) {
        const actor = this;
        const combatant = getCombatantFor(actor);
        const skip = deferredRun || !combatant || declaring || !isDeclaring(game.combat)
            || config.isConcentration                                   // concentration checks are not actions
            || foundry.utils.getProperty(message, 'data.flags.dnd5e.requestResult'); // GM-requested rolls
        if (skip) return wrapped(config, dialog, message);

        const choice = await updateInitiativeConfirmationDialog();
        if (choice === 'cancel') return null;

        if (choice === 'yes') {
            const init = await rollInitiativeD20(actor, checkAbility(actor, config));
            await setInitiative(combatant, 3, init.total);
            await addDeferred(combatant, { type: 'check', fn, userId: game.user.id, config: storableConfig(config), init });
            return null;
        }
        dialog.configure = false; // roll straight away, no second roll window
        return wrapped(config, dialog, message);
    };
}

function checkAbility(actor, config) {
    if (config.ability === 'spellcasting') return actor.spellcastingAbility;
    if (config.ability) return config.ability;
    if (config.skill) return actor.system.skills?.[config.skill]?.ability ?? CONFIG.DND5E.skills[config.skill]?.ability ?? null;
    if (config.tool) return actor.system.tools?.[config.tool]?.ability ?? CONFIG.DND5E.tools?.[config.tool]?.ability ?? null;
    return null;
}

// Roll configuration without anything that can't be saved on a document (such as the click event).
function storableConfig(config) {
    const { event, ...rest } = config;
    try {
        return JSON.parse(JSON.stringify(rest));
    } catch {
        const picked = {};
        for (const key of ['skill', 'tool', 'ability', 'advantage', 'disadvantage']) if (key in rest) picked[key] = rest[key];
        return picked;
    }
}

// Which part of the order an activity belongs to: 3 = support / no damage, 2 = ranged or spell damage,
// 1 = touch / melee damage. Decided from the activity's own data, so it covers every spell, feature and item,
// official or homebrew. Returns the group and the reason (the reason is used by tools/scan-initiative-groups.js).
function initiativeGroupInfo(activity) {
    const range = activity.range ?? {};
    const closeRange = range.units === 'touch' || (range.units === 'ft' && Number(range.value) > 0 && Number(range.value) <= 5);
    // Reach: a reach figure on the attack (10 ft, 15 ft...) or the Reach weapon property.
    const reach = Math.max(Number(range.reach) || 0, Number(activity.item?.system?.range?.reach) || 0);
    const hasReach = reach > 0 || !!activity.item?.system?.properties?.has?.('rch');
    if (activity.type === 'attack') {
        const kind = activity.attack?.type?.value;
        if (kind === 'ranged') return { group: 2, why: 'ranged attack' };
        if (kind === 'melee') return { group: 1, why: hasReach && reach > 5 ? `melee attack with ${reach} ft reach` : hasReach ? 'melee attack with the Reach property' : 'melee attack' };
        if (hasReach || closeRange) return { group: 1, why: 'attack with no melee/ranged type, but it has reach or short range' };
        return { group: 2, why: 'attack with no melee/ranged type, long range' };
    }
    if (activity.type === 'heal') return { group: 3, why: 'healing' };
    const dealsDamage = (activity.damage?.parts?.length ?? 0) > 0 || activity.type === 'damage';
    if (!dealsDamage) return { group: 3, why: `${activity.type} with no damage` };
    return closeRange || hasReach ? { group: 1, why: 'damage at touch, 5 ft or with reach' } : { group: 2, why: 'damage at range or in an area' };
}
const activityGroup = activity => initiativeGroupInfo(activity).group;

// Initiative is stored as group.total (+ Dex tiebreak), e.g. 2.17 or 1.1514.
async function setInitiative(combatant, group, total, chatMessageID) {
    let initiativeString = `${group}.${String(Math.max(0, Math.trunc(total))).padStart(2, '0')}`;
    const tiebreak = game.settings.get('dnd5e', 'initiativeDexTiebreaker');
    const dex = combatant.actor?.system.abilities?.dex?.value;
    if (tiebreak && Number.isFinite(dex)) initiativeString += String(dex).padStart(2, '0');

    if (chatMessageID) await combatant.setFlag(moduleID, 'chatMessageID', chatMessageID);
    // Remember who declared first, for the tracker's declaration order.
    if (!Number.isFinite(combatant.getFlag(moduleID, 'declaredAt'))) await combatant.setFlag(moduleID, 'declaredAt', Date.now());
    return combatant.update({ initiative: Number(initiativeString) });
}

async function updateInitiativeConfirmationDialog() {
    const res = await foundry.applications.api.DialogV2.wait({
        window: { title: 'Update Initiative?' },
        content: '<p>If you wish to use this action to declare your initiative select "Yes"</p>',
        buttons: [
            { action: 'yes', label: 'Yes', default: true },
            { action: 'no', label: 'No' },
            { action: 'cancel', label: 'Cancel' }
        ],
        rejectClose: false
    });
    return res ?? 'cancel';
}

/* ------------------------------------------------------------------ */
/*  The creature's turn: movement, roll mode, then the stored rolls    */
/* ------------------------------------------------------------------ */

Hooks.on('combatTurnChange', async (combat, prior, current) => {
    const combatant = combat.combatant;
    if (!combatant) return;
    // The round itself changed (new round, or going back): turn 0 of the new round is not a creature taking its turn,
    // and the round is only reset (back to declaring) a moment later. No messages to reveal, no prompt.
    if (prior && current && prior.round !== current.round) return;
    if (game.user.id === game.users.find(u => u.active && u.isGM)?.id) await revealMessagesFor(combatant);
    // While actions are still being declared nobody is taking a turn: no prompt, no start-of-turn rules.
    if (!combat.started || phaseOf(combat) !== 'active') return;
    // Start-of-turn effect rules (saves, damage) come first. A creature that loses its turn does not get its prompt.
    const gate = await api.turnRules?.beforeTurn(combat, combatant);
    if (gate?.lost) return;
    await turnPrompt(combatant);
});

async function turnPrompt(combatant) {
    const tokenDoc = combatant.token;
    const plan = tokenDoc?.getFlag(moduleID, 'plan');
    const hasPlan = !!plan?.points?.length && plan.userId === game.user.id;
    const mine = getDeferred(combatant).filter(e => e.userId === game.user.id);
    // The prompt always opens for the person playing this creature: its player, or the GM for creatures with no
    // active player owner. It also opens for anyone who declared something for it.
    const player = combatant.players?.find(u => u.active && !u.isGM);
    const responsible = player ?? game.users.find(u => u.active && u.isGM);
    if (!hasPlan && !mine.length && responsible?.id !== game.user.id) return;

    const fields = [];
    fields.push(`
        <div class="form-group"><label>Movement</label>
            <select name="movement" ${hasPlan ? '' : 'disabled'}>
                ${hasPlan
                    ? '<option value="plan" selected>Use planned path</option><option value="free">Move elsewhere</option>'
                    : '<option value="free" selected>No planned path (move freely)</option>'}
            </select></div>`);
    const needsRollMode = mine.some(e => e.type !== 'save'); // saves are rolled by the targets, not by this creature
    fields.push(`
        <div class="form-group"><label>Roll</label>
            <select name="rollMode" ${needsRollMode ? '' : 'disabled'}>
                <option value="default" selected>System default</option>
                <option value="normal">Normal</option>
                <option value="advantage">Advantage</option>
                <option value="disadvantage">Disadvantage</option>
            </select></div>
        <p class="hint">${needsRollMode
            ? 'Applies to the attack or check you declared. Anything other than System default replaces whatever advantage or disadvantage the system would have applied.'
            : 'Nothing was declared that needs a roll.'}</p>`);

    // Extension point: other features (see scripts/features/) may add their own fields to this prompt.
    // Each extra is { key, html, read(form) }.
    const extras = [];
    Hooks.callAll('actionInitiative.turnPromptFields', { combatant, entries: mine, extras });
    for (const extra of extras) fields.push(extra.html);

    const answer = fields.length ? await foundry.applications.api.DialogV2.wait({
        window: { title: `${combatant.name}'s turn` },
        content: fields.join(''),
        buttons: [{
            action: 'go', label: 'Continue', default: true,
            callback: (event, button) => ({
                movement: button.form?.elements?.movement?.value ?? 'plan',
                rollMode: button.form?.elements?.rollMode?.value ?? 'default',
                extras: Object.fromEntries(extras.map(x => [x.key, x.read(button.form)]))
            })
        }],
        rejectClose: false
    }) : null;
    const { movement = 'plan', rollMode = 'default', extras: extraAnswers = {} } = answer ?? {};

    if (hasPlan) {
        await tokenDoc.unsetFlag(moduleID, 'plan');
        if (movement === 'plan') {
            const result = await playPlannedMove(tokenDoc, plan);
            // The path was cut short: an attack whose target is now out of reach gets a chance to pick another.
            if (result?.stopped) {
                for (const entry of mine.filter(e => e.type === 'attack')) {
                    try { await api.retargetAfterMove?.({ combatant, entry, extraAnswers, tokenDoc }); }
                    catch (err) { console.error(`${moduleID} | choosing a new target after a stopped move failed`, err); }
                }
            }
        }
    }
    if (mine.length) await runDeferred(combatant, mine, rollMode, extraAnswers);
}

async function runDeferred(combatant, entries, mode, extraAnswers = {}) {
    const done = new Set(entries.map(e => e.id));
    const remaining = getDeferred(combatant).filter(e => !done.has(e.id));
    if (remaining.length) await combatant.setFlag(moduleID, 'deferred', remaining);
    else await combatant.unsetFlag(moduleID, 'deferred');

    advOverride = mode === 'default' ? null : mode;
    deferredRun = true;
    const saves = [];
    try {
        for (const entry of entries) {
            if (entry.type === 'save') {
                saves.push(entry); // handled after the loop, so the roll-mode override can't touch other creatures' saves
            } else if (entry.type === 'use') {
                await playMidiUse(combatant, entry, extraAnswers);
            } else if (entry.type === 'attack') {
                const activity = fromUuidSync(entry.activityUuid);
                if (!activity) continue;
                const messageConfig = { create: false };
                if (entry.messageId) messageConfig.data = { system: { origin: entry.messageId } };
                // Extension point: features may change the roll configuration or leave a note for the card.
                const ctx = { combatant, entry, activity, extraAnswers, rollConfig: {}, notes: [] };
                Hooks.callAll('actionInitiative.preDeferredAttack', ctx);
                // The result is written into the action's card instead of posting another message.
                // Normally the roll made at declaration is revealed and used. Picking Normal, Advantage or Disadvantage
                // in the turn prompt rolls the attack again instead (the initiative stays as declared).
                let roll;
                if (entry.attackRoll && mode === 'default') {
                    const s = entry.attackRoll, penalty = ctx.penalty ?? 0;
                    roll = {
                        total: s.total + penalty,
                        formula: penalty ? `${s.formula} ${penalty < 0 ? '-' : '+'} ${Math.abs(penalty)}` : s.formula,
                        hasAdvantage: s.mode === 'advantage', hasDisadvantage: s.mode === 'disadvantage',
                        isCritical: s.crit, isFumble: s.fumble
                    };
                } else {
                    const rolls = await activity.rollAttack(ctx.rollConfig, { configure: false }, messageConfig);
                    roll = rolls?.[0];
                }
                if (roll && entry.messageId) {
                    await setCardFlag(entry.messageId, 'attack', {
                        total: roll.total,
                        formula: roll.formula,
                        mode: roll.hasAdvantage ? 'advantage' : roll.hasDisadvantage ? 'disadvantage' : 'normal',
                        crit: !!roll.isCritical,
                        fumble: !!roll.isFumble,
                        note: ctx.notes.join('; ')
                    });
                }
                if (roll) {
                    for (const fn of api.afterAttack) {
                        try { await fn({ combatant, entry, activity, roll, cardId: entry.messageId ?? null, notes: ctx.notes }); }
                        catch (err) { console.error(`${moduleID} | a feature failed after the attack`, err); }
                    }
                }
            } else {
                const rolls = await combatant.actor?.[entry.fn]?.(entry.config, { configure: false },
                    { data: { flags: { [moduleID]: { initiative: entry.init } } } });
                const id = (Array.isArray(rolls) ? rolls[0] : rolls)?.parent?.id;
                if (id) focusChat(id);
            }
        }
    } finally {
        deferredRun = false;
        advOverride = null;
    }
    for (const entry of saves) {
        let handled = false;
        if (api.handleSave) {
            try { handled = await api.handleSave(combatant, entry); }
            catch (err) { console.error(`${moduleID} | a feature failed while resolving a save`, err); }
        }
        if (!handled) await requestSaves(combatant, entry);
    }
}

// Midi QOL mode, on the creature's turn: aim at the declared targets and let Midi run the whole action.
async function playMidiUse(combatant, entry, extraAnswers) {
    const activity = fromUuidSync(entry.activityUuid);
    if (!activity) return;
    if (entry.messageId) await setCardFlag(entry.messageId, 'played', true);

    const targets = (entry.targets ?? []).map(uuid => fromUuidSync(uuid)?.object).filter(Boolean);
    // Nothing was targeted when the action was declared: let the player pick a target now, before Midi asks.
    if (!targets.length && activity.type === 'attack') {
        await foundry.applications.api.DialogV2.wait({
            window: { title: `${activity.item.name}: choose a target` },
            content: '<p>No target was chosen when this action was declared. Click the creature you want to attack (it gets a target marker), then press Continue.</p>',
            buttons: [{ action: 'go', label: 'Continue', default: true }],
            rejectClose: false
        });
    }
    // Extension point: a feature (such as Change Target) may swap the targets itself, and then adds a note.
    const ctx = { combatant, entry, activity, extraAnswers, rollConfig: {}, notes: [] };
    Hooks.callAll('actionInitiative.preDeferredAttack', ctx);
    if (!ctx.notes.length && targets.length) {
        targets.forEach((t, i) => t.setTarget(true, { releaseOthers: i === 0, groupSelection: true }));
    }
    try {
        const api = globalThis.MidiQOL;
        if (typeof api?.completeActivityUse === 'function') await api.completeActivityUse(activity, {}, {}, {});
        else await activity.use({}, {}, {});
    } catch (err) {
        console.error(`${moduleID} | Midi QOL could not play ${activity.item?.name}`, err);
        ui.notifications.error(`Action Initiative V2: ${activity.item?.name} could not be played through Midi QOL. See the console (F12).`);
    }
}

/* ------------------------------------------------------------------ */
/*  Saving throws forced by an action                                  */
/* ------------------------------------------------------------------ */

// On the acting creature's turn, ask each target's owner to roll the save the action calls for.
async function requestSaves(combatant, entry) {
    const activity = fromUuidSync(entry.activityUuid);
    if (!activity) return;
    const targets = entry.targets?.length ? entry.targets : [...game.user.targets].map(t => t.document.uuid);
    if (!targets.length) {
        ui.notifications.warn(`${activity.item.name}: no targets were selected, so no saving throws were requested.`);
        return;
    }
    const payloadBase = {
        activityUuid: entry.activityUuid,
        cardId: entry.messageId,
        ability: activity.save?.ability?.first?.() ?? activity.ability ?? null,
        dc: activity.save?.dc?.value ?? null,
        attacker: combatant.name,
        action: activity.item.name
    };
    for (const tokenUuid of targets) {
        const actor = fromUuidSync(tokenUuid)?.actor;
        if (!actor) continue;
        const owners = game.users.filter(u => u.active && !u.isGM && actor.testUserPermission(u, 'OWNER')).map(u => u.id);
        const recipients = owners.length ? owners : game.users.filter(u => u.active && u.isGM).map(u => u.id);
        const payload = { ...payloadBase, tokenUuid };
        if (recipients.includes(game.user.id)) await promptSave(payload);
        else if (socket) socket.executeForUsers('promptSave', recipients, payload);
    }
}

// Runs on the target's owner: explain the effect and roll the save.
async function promptSave(p) {
    const tokenDoc = fromUuidSync(p.tokenUuid);
    const actor = tokenDoc?.actor;
    if (!actor) return;
    const abilityLabel = CONFIG.DND5E.abilities[p.ability]?.label ?? p.ability ?? 'saving throw';
    const go = await foundry.applications.api.DialogV2.wait({
        window: { title: `${tokenDoc.name}: saving throw` },
        content: `<p><strong>${p.attacker}</strong> uses <strong>${p.action}</strong>.
            ${tokenDoc.name} must make a <strong>${abilityLabel}</strong> saving throw${p.dc ? ` (DC ${p.dc})` : ''}.</p>`,
        buttons: [{ action: 'roll', label: 'Roll Save', default: true }],
        rejectClose: false
    });
    if (go !== 'roll') return null;

    const activity = p.activityUuid ? fromUuidSync(p.activityUuid) : null;
    const data = { speaker: ChatMessage.getSpeaker({ actor, scene: canvas.scene, token: tokenDoc }) };
    if (activity && p.cardId) data.system = { ...activity.messageSources, origin: p.cardId };
    const rolls = await actor.rollSavingThrow({ ability: p.ability, target: p.dc ?? undefined }, {}, { data });
    const roll = Array.isArray(rolls) ? rolls[0] : rolls;
    if (!roll) return null;
    return { tokenUuid: p.tokenUuid, total: roll.total, success: Number.isFinite(p.dc) ? roll.total >= p.dc : null };
}

// The turn prompt's roll mode replaces what the system worked out for the rolls built during runDeferred.
Hooks.on('dnd5e.postRollConfiguration', rolls => {
    if (!advOverride) return;
    const ADV = CONFIG.Dice.D20Roll.ADV_MODE;
    const value = advOverride === 'advantage' ? ADV.ADVANTAGE : advOverride === 'disadvantage' ? ADV.DISADVANTAGE : ADV.NORMAL;
    for (const roll of rolls) {
        if (!(roll instanceof CONFIG.Dice.D20Roll)) continue;
        roll.options.advantageMode = value;
        try { // in case dnd5e already applied the advantage it worked out
            if (roll.options.configured) { roll.d20?.applyAdvantage?.(value); roll.resetFormula?.(); }
        } catch { /* nothing more to do */ }
    }
});

/* ------------------------------------------------------------------ */
/*  Damage: rolled from the card, with the result put in the card      */
/* ------------------------------------------------------------------ */

// Blocks the damage button while the attack is still waiting for the creature's turn.
// Otherwise the damage dialog asks Critical or Normal, and the result replaces the button in the card.
async function gateDamage(wrapped, config = {}, dialog = {}, message = {}) {
    const activity = this;
    if (midiActive()) return wrapped(config, dialog, message); // Midi runs damage itself
    const combatant = getCombatantFor(activity.actor);
    const waiting = combatant && isDeclaring(game.combat)
        && getDeferred(combatant).some(e => e.type === 'attack' && e.activityUuid === activity.uuid);
    if (waiting) {
        ui.notifications.info(`${activity.item.name}: the attack and damage are saved until ${combatant.name}'s turn in initiative.`);
        return;
    }

    const cardId = config.event?.target?.closest?.('[data-message-id]')?.dataset?.messageId;
    if (!cardId || !game.messages.has(cardId)) return wrapped(config, dialog, message);

    message.create = false; // no separate damage message
    const rolls = await wrapped(config, dialog, message);
    if (rolls?.length) {
        await setCardFlag(cardId, 'damage', {
            total: rolls.reduce((sum, r) => sum + (r.total ?? 0), 0),
            formula: rolls.map(r => r.formula).join(' + '),
            types: rolls.map(r => r.options?.type).filter(Boolean),
            parts: rolls.map(r => ({ type: [].concat([...(r.options?.types ?? [])].length ? [...r.options.types] : (r.options?.type ?? [])).join('/'), total: r.total, formula: r.formula })),
            crit: rolls.some(r => r.isCritical)
        });
    }
    return rolls;
}

// Writes a flag on a chat card. Players may not own the card, so fall back to the GM.
async function setCardFlag(messageId, key, value) {
    const msg = game.messages.get(messageId);
    console.log(`${moduleID} | setCardFlag ${key} on ${messageId}:`, msg ? 'card found' : 'CARD NOT FOUND');
    if (!msg) return;
    try {
        await msg.setFlag(moduleID, key, value);
    } catch {
        if (socket) await socket.executeAsGM('setCardFlag', messageId, key, value);
    }
}

// Draw the initiative, attack and damage results inside the action's own chat card.
// The creature's token picture at the top left of every card it speaks, including the system's own cards (spell
// cards, damage rolls) and not only the ones this module draws.
function addPortrait(message, el) {
    const header = el?.querySelector?.('.message-header');
    if (!header || header.querySelector(`.${moduleID}-portrait`)) return;
    const speaker = message.speaker ?? {};
    if (!speaker.token && !speaker.actor) return;
    const scene = (speaker.scene ? game.scenes.get(speaker.scene) : null) ?? canvas.scene;
    const tokenDoc = speaker.token ? (scene?.tokens?.get(speaker.token) ?? canvas.scene?.tokens?.get(speaker.token)) : null;
    const actor = game.actors.get(speaker.actor) ?? tokenDoc?.actor;
    const src = tokenDoc?.texture?.src ?? actor?.prototypeToken?.texture?.src ?? actor?.img;
    if (!src) return;
    const img = document.createElement('img');
    img.className = `${moduleID}-portrait`;
    img.src = src;
    img.alt = '';
    img.style.cssText = 'width:36px;height:36px;object-fit:contain;border:none;flex:0 0 36px;margin-right:6px;';
    header.style.display = 'flex';
    header.style.alignItems = 'center';
    header.prepend(img);
}

function drawCard(message, html, source) {
    addPortrait(message, html instanceof HTMLElement ? html : html?.[0]);
    const f = message.flags?.[moduleID];
    if (!f) return;
    console.log(`${moduleID} | drawing card ${message.id}: flags =`, Object.keys(f).join(', ') || '(none)');
    if (!(f.attack || f.damage || f.pendingAttack || f.played)) return;
    const el = html instanceof HTMLElement ? html : html?.[0];
    if (!el) { console.warn(`${moduleID} | card ${message.id}: no HTML element to draw into`); return; }
    if (el.querySelector(`.${moduleID}-lines, .${moduleID}-result`)) return; // already drawn in this render

    const swapButton = (action, markup) => {
        const button = el.querySelector(`[data-action="${action}"]`);
        if (!button) return false;
        const result = document.createElement('div');
        result.className = `${moduleID}-result`;
        result.style.cssText = 'text-align:center;padding:2px 4px;';
        result.innerHTML = markup;
        button.replaceWith(result);
        return true;
    };

    // A roll shown like dnd5e's own roll results: a label, the formula and the total in a box.
    const TONES = { hit: ['rgba(40,150,60,.45)', '#3fbf5a'], miss: ['rgba(190,40,40,.45)', '#d64545'], resist: ['rgba(215,190,40,.45)', '#e6cc3a'], mixed: ['rgba(200,140,30,.45)', '#d9a032'] };
    const rollBox = (label, formula, total, tag = '', note = '', unknown = false, tone = null) => `
        <div class="${moduleID}-roll" style="margin:4px 0;position:relative;">
            <div style="display:flex;justify-content:space-between;align-items:baseline;font-size:var(--font-size-12,12px);">
                <strong>${label}</strong><span>${tag}</span>
            </div>
            <div style="position:static;">
                <div class="${moduleID}-formula" style="position:static;text-align:center;font-size:var(--font-size-11,11px);opacity:.8;">${formula ?? ''}</div>
                <div class="${moduleID}-total" style="position:static;display:block;font-weight:bold;line-height:1.4;margin:2px auto;padding:4px 0;text-align:center;border:1px solid var(--color-border-light-tertiary,#7a7971);border-radius:4px;background:${tone ? TONES[tone][0] : 'rgba(0,0,0,.25)'};${tone ? `border-color:${TONES[tone][1]};` : ''}font-size:var(--font-size-20,20px);${unknown ? 'opacity:.6;' : ''}">${total}</div>
            </div>
            ${note ? `<div style="text-align:center;font-size:var(--font-size-11,11px);"><em>${note}</em></div>` : ''}
        </div>`;

    const lines = [];
    // The initiative roll is not shown on the card at all (the tracker reveals it on the creature's turn).
    // Attack row: the result, or "???" while the attack waits for the creature's turn.
    const waiting = !!f.pendingAttack && !f.attack && !f.played;
    let attackMarkup = null;
    if (f.played) { // Midi QOL mode: the action itself was played, in full, on the creature's turn
        attackMarkup = '<em>Played on the creature\'s turn. See the action\'s own card for the attack and damage.</em>';
    } else if (f.attack) {
        const a = f.attack;
        const mode = a.mode === 'advantage' ? 'Advantage' : a.mode === 'disadvantage' ? 'Disadvantage' : '';
        const crit = a.crit ? 'Critical!' : a.fumble ? 'Fumble!' : '';
        // Green if the attack lands, red if it misses (mixed amber when there are several targets). Needs auto-resolve.
        const rows = f.resolution?.kind === 'attack' ? f.resolution.rows ?? [] : [];
        // Per target: green = hit, yellow = hit but resisted, red = miss or immune.
        const kind = r => (r.result !== 'hit' && r.result !== 'crit') || r.mitigation === 'immune' ? 'miss'
            : r.mitigation === 'resist' ? 'resist' : 'hit';
        const kinds = new Set(rows.map(kind));
        const tone = !rows.length ? null : kinds.size === 1 ? [...kinds][0] : 'mixed';
        attackMarkup = rollBox('Attack', a.formula, a.total, mode, [crit, a.note].filter(Boolean).join(' · '), false, tone);
    } else if (waiting) {
        attackMarkup = rollBox('Attack', '', '???', '', `rolled on ${f.pendingAttack.creature}'s turn`, true);
    }
    if (attackMarkup && !swapButton('rollAttack', attackMarkup)) lines.push(`<div>${attackMarkup}</div>`);

    // Damage row: the result, "???" until the attack has been rolled, then a Damage button.
    let damageMarkup = null;
    if (f.damage) {
        const d = f.damage;
        // Breakdown by damage type, e.g. "7 slashing (1d8 + 3) · 3 fire (1d6)", when there is more than one part.
        const breakdown = (d.parts?.length ?? 0) > 1
            ? d.parts.map(p => `<strong>${p.total}</strong> ${p.type || 'untyped'} <small>(${p.formula})</small>`).join('<br>')
            : '';
        damageMarkup = rollBox(`Damage${d.crit ? ' (Critical)' : ''}`, d.formula, d.total, d.parts?.length > 1 ? '' : d.types.join(', '), breakdown);
    } else if (waiting && f.pendingAttack.hasDamage) {
        damageMarkup = rollBox('Damage', '', '???', '', 'rolled after the attack', true);
    }
    if (damageMarkup && !swapButton('rollDamage', damageMarkup)) lines.push(`<div>${damageMarkup}</div>`);

    // Once the attack is rolled, this module supplies the Damage button itself (dnd5e's own one can't be
    // relied on here), so it always works for the GM and for whoever owns the card.
    const needsDamageButton = !!f.attack && !f.damage && !f.resolution && !!f.pendingAttack?.hasDamage && message.isOwner;
    if (needsDamageButton) el.querySelectorAll('[data-action="rollDamage"]').forEach(b => b.remove());

    if (lines.length || needsDamageButton) {
        const block = document.createElement('div');
        block.className = `${moduleID}-lines`;
        block.style.cssText = 'padding:4px 6px;';
        block.innerHTML = lines.join('');
        if (needsDamageButton) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `${moduleID}-damage`;
            button.style.cssText = 'pointer-events:auto;cursor:pointer;margin-top:4px;';
            button.innerHTML = '<i class="fa-solid fa-burst"></i> Damage';
            button.addEventListener('click', async event => {
                event.preventDefault();
                event.stopPropagation();
                console.log(`${moduleID} | Damage button clicked on card ${message.id}`);
                try {
                    const activity = message.getAssociatedActivity?.()
                        ?? (f.pendingAttack.activityUuid ? await fromUuid(f.pendingAttack.activityUuid) : null);
                    if (!activity) return ui.notifications.warn('Action Initiative V2: could not find the action this card belongs to.');
                    button.disabled = true;
                    const rolls = await activity.rollDamage({ event }, {});
                    if (!rolls) button.disabled = false; // the dialog was closed without rolling
                } catch (err) {
                    button.disabled = false;
                    console.error(`${moduleID} | damage roll failed`, err);
                    ui.notifications.error('Action Initiative V2: the damage roll failed. See the console (F12).');
                }
            });
            block.append(button);
        }
        const target = el.querySelector('.message-content') ?? el;
        target.append(block);
        console.log(`${moduleID} | drew ${lines.length} row(s) on card ${message.id} (${source}) inside <${target.tagName.toLowerCase()} class="${target.className}">`);
    }
}
// Draw while the card is built, and again after dnd5e has finished its own changes to it.
Hooks.on('renderChatMessageHTML', (message, html) => drawCard(message, html, 'core'));
Hooks.on('dnd5e.renderChatMessage', (message, html) => drawCard(message, html, 'dnd5e'));

/* ------------------------------------------------------------------ */
/*  Bring everyone's chat to a message                                 */
/* ------------------------------------------------------------------ */

// Switch the sidebar to the chat tab (activateTab was replaced by changeTab in Foundry 13).
function openChatTab() {
    if (typeof ui.sidebar?.changeTab === 'function') ui.sidebar.changeTab('chat', 'primary');
    else ui.sidebar?.activateTab?.('chat');
}

function showMessage(id, tries = 0) {
    if (!id) return;
    const el = ui.chat?.element?.querySelector(`li[data-message-id="${id}"]`);
    if (!el) { // message may not be drawn yet, or this user may not be allowed to see it
        if (tries < 10) setTimeout(() => showMessage(id, tries + 1), 200);
        return;
    }
    openChatTab();
    el.scrollIntoView({ block: 'center' });
}

function focusChat(messageId) {
    if (!messageId || !game.settings.get(moduleID, 'focusChat')) return;
    if (socket) socket.executeForEveryone('showMessage', messageId);
    else showMessage(messageId);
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
        // Players only see moves planned by players (their own and their party's). Anything the GM planned,
        // whatever the creature is, stays secret, so enemy plans can't show.
        if (!game.user.isGM) {
            const author = game.users.get(plan.userId);
            if (!author || author.isGM) continue;
        }
        // The GM does not see anything a player planned (their own character or a friendly NPC they control),
        // so the GM cannot plan against it. Moves the GM planned stay visible to the GM.
        if (game.user.isGM && game.users.get(plan.userId) && !game.users.get(plan.userId).isGM) continue;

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

// A creature blocks a move when it is on the other side: its disposition differs from the mover's.
// (Planning ignores this completely; only playing the path on the turn stops at them.)
function blocksMove(mover, other) {
    if (other.id === mover.id || !other.actor || other.hidden) return false;
    if (other.actor.system?.attributes?.hp?.value === 0) return false; // a fallen creature doesn't block
    return other.disposition !== mover.disposition;
}

function overlapsToken(x, y, w, h, other, size) {
    const inset = size * 0.1; // squeezing past an edge doesn't count
    const ax = x + inset, ay = y + inset, aw = w - inset * 2, ah = h - inset * 2;
    const bx = other.x + inset, by = other.y + inset, bw = other.width * size - inset * 2, bh = other.height * size - inset * 2;
    return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

// Walk the planned points and cut the path short in front of the first creature on the other side.
// Returns the points that can still be walked and the creature that stopped the move (or null).
function trimPlannedPath(tokenDoc, points) {
    if (!game.settings.get(moduleID, 'stopPlannedMoves') || !canvas?.ready) return { points, blocker: null };
    const size = canvas.grid.size;
    const w = tokenDoc.width * size, h = tokenDoc.height * size;
    const blockers = canvas.scene.tokens.filter(d => blocksMove(tokenDoc, d));
    if (!blockers.length) return { points, blocker: null };
    const snap = pt => {
        try {
            const p = canvas.grid.getSnappedPoint(pt, { mode: CONST.GRID_SNAPPING_MODES.TOP_LEFT_CORNER });
            if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p;
        } catch { /* fall through */ }
        return pt;
    };
    const free = pt => !blockers.some(b => overlapsToken(pt.x, pt.y, w, h, b, size));
    const kept = [];
    let prev = { x: tokenDoc.x, y: tokenDoc.y };
    for (const p of points) {
        const steps = Math.max(1, Math.ceil(Math.hypot(p.x - prev.x, p.y - prev.y) / (size / 4)));
        let last = prev;
        for (let i = 1; i <= steps; i++) {
            const pt = { x: prev.x + (p.x - prev.x) * i / steps, y: prev.y + (p.y - prev.y) * i / steps };
            const hit = blockers.find(b => overlapsToken(pt.x, pt.y, w, h, b, size));
            if (hit) {
                let stop = snap(last);
                if (!free(stop)) stop = last;
                if (Math.hypot(stop.x - tokenDoc.x, stop.y - tokenDoc.y) > 1) kept.push({ x: stop.x, y: stop.y });
                return { points: kept, blocker: hit };
            }
            last = pt;
        }
        kept.push({ x: p.x, y: p.y });
        prev = p;
    }
    return { points: kept, blocker: null };
}

// Play out a planned path as if the player had just finished dragging the token. Stops in front of a creature
// on the other side. Returns { blocker } (null when the whole path was walked).
async function playPlannedMove(tokenDoc, plan) {
    const { points, blocker } = trimPlannedPath(tokenDoc, plan.points.map(p => ({ x: p.x, y: p.y })));
    planBypass = true;
    try {
        if (points.length) {
            if (typeof tokenDoc.move === 'function') {
                try {
                    await tokenDoc.move(points, { method: 'api', showRuler: true });
                } catch (err) {
                    console.warn(`${moduleID} | TokenDocument#move failed, moving step by step instead`, err);
                    for (const p of points) await tokenDoc.update({ x: p.x, y: p.y }, { animate: true });
                }
            } else {
                for (const p of points) await tokenDoc.update({ x: p.x, y: p.y }, { animate: true });
            }
        }
    } finally {
        planBypass = false;
    }
    // The system (dnd5e "Movement Automation") may also cut the move short itself: if the token did not get where the
    // path ended, it was stopped by something, and the attack's target may be out of reach.
    let stopped = !!blocker;
    let stoppedBy = blocker;
    const last = plan.points.at(-1);
    if (!stopped && last && canvas?.ready && Math.hypot(tokenDoc.x - last.x, tokenDoc.y - last.y) > canvas.grid.size / 2) {
        stopped = true;
        const others = canvas.scene.tokens.filter(d => blocksMove(tokenDoc, d));
        stoppedBy = others.sort((a, b) => Math.hypot(a.x - tokenDoc.x, a.y - tokenDoc.y) - Math.hypot(b.x - tokenDoc.x, b.y - tokenDoc.y))[0] ?? null;
    }
    if (stopped) {
        await ChatMessage.create({ content: `<em>${tokenDoc.name}'s move was stopped${stoppedBy ? ` by ${stoppedBy.name}` : ''}.</em>` });
    }
    return { blocker: stoppedBy, stopped };
}


/* ------------------------------------------------------------------ */
/*  Action descriptions in chat                                        */
/* ------------------------------------------------------------------ */

// Open any collapsed description on an action card. If the card has no description text, fill it in from the item.
Hooks.on('renderChatMessageHTML', (message, html) => {
    if (!game.settings.get(moduleID, 'showDescriptions')) return;
    const el = html instanceof HTMLElement ? html : html?.[0];
    if (!el) return;

    const parts = el.querySelectorAll('.card-header, .card-description, .description.collapsible');
    if (!parts.length) return; // not an action card
    parts.forEach(part => part.classList.remove('collapsed'));

    const box = el.querySelector('.card-description');
    if (box?.textContent.trim() || el.querySelector(`.${moduleID}-description`)) return;
    addItemDescription(message, el, box);
});

async function addItemDescription(message, el, box) {
    try {
        const item = message.getAssociatedItem?.();
        const raw = item?.system?.description?.value;
        if (!raw) return;
        if (item.system.identified === false && !game.user.isGM) return; // don't give away unidentified items

        const enrich = foundry.applications?.ux?.TextEditor?.implementation?.enrichHTML ?? TextEditor.enrichHTML;
        const text = await enrich.call(foundry.applications?.ux?.TextEditor?.implementation ?? TextEditor, raw, {
            rollData: item.getRollData?.() ?? {}, relativeTo: item, secrets: item.isOwner
        });
        if (el.querySelector(`.${moduleID}-description`)) return;
        const block = document.createElement('div');
        block.className = `${moduleID}-description`;
        block.style.cssText = 'padding:4px 6px;';
        block.innerHTML = text;
        (box ?? el.querySelector('.message-content') ?? el).append(block);
    } catch (err) {
        console.warn(`${moduleID} | could not add the description to a chat card`, err);
    }
}
