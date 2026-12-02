const moduleID = 'action-initiative';

const lg = x => console.log(x);

let timerInterval;
let socket;


Hooks.once('init', () => {
    libWrapper.register(moduleID, 'CONFIG.Combat.documentClass.prototype._sortCombatants', newSortCombatants, 'OVERRIDE');
    libWrapper.register(moduleID, 'CONFIG.Token.objectClass.prototype._drawEffects', drawTargets, 'WRAPPER');
    libWrapper.register(moduleID, 'CONFIG.Item.documentClass.prototype.use', useItem, 'MIXED');
    libWrapper.register(moduleID, 'CONFIG.DND5E.activityTypes.attack.documentClass.prototype.rollAttack', rollAttack, 'MIXED');
    libWrapper.register(moduleID, 'CONFIG.Combatant.documentClass.prototype.getGroupingKey', getGroupingKey, 'OVERRIDE');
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
});

Hooks.once('ready', () => {
    if (game.settings.get(moduleID, 'timerStartTime')) startTimer();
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
        const initativeRevealed = combatant.isOwner || combatant.getFlag(moduleID, 'initiativeRevealed');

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

            const isOwner = combatant.players.some(u => u.isOwner);

            if (combatant.getFlag(moduleID, 'initiativeRevealed') || isOwner || game.user.isGM) initiativeDiv.innerText = newText;
            else initiativeDiv.innerText = '?';


            initiativeDiv.addEventListener('click', ev => {
                ev.preventDefault();
                ev.stopPropagation();
                const combatantID = ev.target.closest('li.combatant').dataset.combatantId;
                const combatant = game.combat.combatants.get(combatantID);
                if (!combatant) return;

                const chatMessageID = combatant.getFlag(moduleID, 'chatMessageID');
                const chatMessageEl = ui.chat.element.querySelector(`li[data-message-id="${chatMessageID}"`);
                if (chatMessageEl) {
                    ui.sidebar.activateTab('chat');
                    chatMessageEl.scrollIntoView();
                }
            });
        }
    }

    if (!game.settings.get(moduleID, 'enableHideInitiative')) return;

    if (!game.user.isGM) {
        const combatantLiNodeList = combatantOl.querySelectorAll('li');
        const combatantArr = Array.prototype.slice.call(combatantLiNodeList, 0);

        combatantArr.sort((a, b) => {
            const combatantA = game.combat.combatants.get(a.dataset.combatantId);
            const combatantB = game.combat.combatants.get(b.dataset.combatantId);

            const aOwner = combatantA.players.some(u => u.isOwner);
            const bOwner = combatantB.players.some(u => u.isOwner);

            const aInitiativeRevealed = combatantA.getFlag(moduleID, 'initiativeRevealed') || aOwner;
            const bInitiativeRevealed = combatantB.getFlag(moduleID, 'initiativeRevealed') || bOwner;

            if (!aInitiativeRevealed && !bInitiativeRevealed) return combatantA.name.localeCompare(combatantB.name);

            if (!aInitiativeRevealed) return 1;

            if (!bInitiativeRevealed) return -1;

        });

        combatantArr.forEach(n => n.parentNode.append(n));

    }

});

Hooks.on('updateCombatant', (combatant, data, context, id) => {
    if (game.user.id !== game.users.find(u => u.active && u.isGM)?.id) return;

    if (combatant[moduleID]) return combatant[moduleID] = false;

    const combat = context.parent;
    const { turns } = combat;
    const allRolled = turns.every(t => t.initiative);
    if (allRolled) return combat.update({ turn: 0 });
});

Hooks.on('combatRound', (combat, updateData, updateOptions) => onRoundStart(combat));

Hooks.on('dnd5e.postUseActivity', async (activity, usageConfig, results) => {
    const item = fromUuidSync(activity.item.uuid);
    if (!item.getFlag(moduleID, 'updateInitiative')) return;
    if (game.user.id !== item.getFlag(moduleID, 'updateInitiative')) return;
    await item.unsetFlag(moduleID, 'updateInitiative');

    const { actor } = item;
    if (!actor.inCombat) return;
    if (item.hasAttack) return;

    if (item.hasDamage || item.type === 'spell' || item.hasSave) {
        const spellAbl = actor.system.attributes.spellcasting || item.system.save.ability;
        const spellMod = actor.system.abilities[spellAbl]?.mod;
        if (spellMod !== undefined) {
            const token = actor.getActiveTokens(false, true)[0];
            const combatant = token?.combatant;
            if (combatant) {
                const roll = new game.system.dice.D20Roll('d20 + @spellMod', { spellMod });
                const chatData = {
                    user: game.user.id,
                    speaker: ChatMessage.getSpeaker({ actor }),
                    flavor: `${token.name} rolls for Initiatve!`
                };
                const chatMessage = await roll.toMessage(chatData);
                let initiativeString = ``;
                if (item.isHealing || !item.hasDamage) initiativeString += '3.';
                else if (item.system.range.units === 'touch') initiativeString += '1.';
                else initiativeString += '2.';
                initiativeString += `${roll.total}`.padStart(2, '0');
                if (game.settings.get('dnd5e', 'initiativeDexTiebreaker')) initiativeString += `${actor.system.abilities.dex.value}`.padStart(2, '0');

                item.updateInitiative = false;
                await combatant.setFlag(moduleID, 'chatMessageID', chatMessage.id);
                return combatant.update({ initiative: Number(initiativeString) });
            }
        }
    }
});

Hooks.on('dnd5e.rollAttackV2', async (rolls, data) => {
    const item = fromUuidSync(data.subject?.item.uuid);
    const roll = rolls[0];
    if (!item || !roll) return;

    if (!item.getFlag(moduleID, 'updateInitiative')) return;
    if (game.user.id !== item.getFlag(moduleID, 'updateInitiative')) return;

    await item.unsetFlag(moduleID, 'updateInitiative');

    const isRanged = data.subject.attack.type.value === 'ranged'
    let initiativeString = isRanged ? '2.' : '1.';
    initiativeString += `${roll.total}`.padStart(2, '0');
    const { actor } = item;
    if (actor && game.settings.get('dnd5e', 'initiativeDexTiebreaker')) initiativeString += `${actor.system.abilities.dex.value}`.padStart(2, '0');
    const initiative = Number(initiativeString);
    const combatant = actor.getActiveTokens()[0]?.combatant;
    if (combatant && game.combat.combatants.has(combatant.id)) {
        const chatMessage = game.messages.contents[game.messages.contents.length - 1];

        item.updateInitiative = false;
        await combatant.setFlag(moduleID, 'chatMessageID', chatMessage.id);
        return combatant.update({ initiative });
    }
});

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
        const promises = [];
        game.combat.combatants.forEach(c => {
            promises.push(c.setFlag(moduleID, 'initiativeRevealed', false));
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

function newSortCombatants(a, b) {
    const ia = Number.isNumeric(a.initiative) ? a.initiative : Infinity;
    const ib = Number.isNumeric(b.initiative) ? b.initiative : Infinity;
    return (ib - ia) || (a.id > b.id ? 1 : -1);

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

async function useItem(wrapped, ...args) {
    const item = this;
    const { actor } = item;
    if (!actor?.inCombat) return wrapped(...args);
    if (item.hasAttack) return wrapped(...args);

    if (item.hasDamage || item.type === 'spell' || item.hasSave) {
        const dialogConfirm = await updateInitiativeConfirmationDialog();
        if (dialogConfirm === 'cancel') return;

        if (dialogConfirm === 'yes') await item.setFlag(moduleID, 'updateInitiative', game.user.id);
    }
    return wrapped(...args);
}

async function rollAttack(wrapped, ...args) {
    const item = fromUuidSync(this.item.uuid);
    const dialogConfirm = await updateInitiativeConfirmationDialog();
    if (dialogConfirm === 'cancel') return;

    if (dialogConfirm === 'yes') await item.setFlag(moduleID, 'updateInitiative', game.user.id);
    return wrapped(...args);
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
