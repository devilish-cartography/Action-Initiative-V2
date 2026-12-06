/*
 * Feature: Cover
 *
 * Works out how much cover a target has from an attacker, using the standard 5e method: from the attacker's best
 * corner, trace lines to the four corners of the target's space. Walls and other creatures in the way block lines.
 *   - one or two lines blocked (or a creature in the way):  half cover        +2 AC
 *   - three lines blocked:                                  three-quarters    +5 AC
 *   - all four blocked:                                     total cover       can't be targeted
 * Other features read it through `ActionInitiativeAPI.cover.measure(attackerToken, targetToken)`:
 * Change Target shows it next to each creature, and Auto-resolve adds it to the target's AC.
 *
 * To switch it off: untick "Apply cover to attacks" in the module settings, or remove this file from
 * "esmodules" in module.json. Console lines start with `action-initiative | cover`.
 */

const MODULE_ID = 'action-initiative';
const api = globalThis.ActionInitiativeAPI;

const LEVELS = [
    { level: 0, bonus: 0, label: '' },
    { level: 1, bonus: 2, label: 'half cover, +2 AC' },
    { level: 2, bonus: 5, label: 'three-quarters cover, +5 AC' },
    { level: 3, bonus: Infinity, label: 'total cover' }
];

Hooks.once('init', () => {
    game.settings.register(MODULE_ID, 'enableCover', {
        name: 'Apply cover to attacks',
        hint: 'Work out cover between the attacker and the target (walls and creatures in the way). Half cover adds 2 to AC, three-quarters adds 5, and a target with total cover can\'t be attacked. Shown on the Change Target list and added to AC when attacks are resolved.',
        scope: 'world',
        config: true,
        type: Boolean,
        default: true
    });
});

const enabled = () => game.settings.get(MODULE_ID, 'enableCover');

function corners(token) {
    const d = token.document, size = canvas.grid.size;
    const x = d.x, y = d.y, w = d.width * size, h = d.height * size;
    return [{ x, y }, { x: x + w, y }, { x, y: y + h }, { x: x + w, y: y + h }];
}

function wallBlocks(from, to) {
    try {
        return !!CONFIG.Canvas.polygonBackends.move.testCollision(from, to, { type: 'move', mode: 'any' });
    } catch {
        return false;
    }
}

// Does the line from a to b cross this rectangle?
function crossesRect(a, b, rect) {
    let t0 = 0, t1 = 1;
    const dx = b.x - a.x, dy = b.y - a.y;
    const clip = (p, q) => {
        if (p === 0) return q >= 0;
        const r = q / p;
        if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
        return true;
    };
    return clip(-dx, a.x - rect.x) && clip(dx, rect.x + rect.w - a.x)
        && clip(-dy, a.y - rect.y) && clip(dy, rect.y + rect.h - a.y);
}

function creatureBlocks(from, to, attacker, target) {
    const size = canvas.grid.size;
    return canvas.tokens.placeables.some(t => {
        if (t === attacker || t === target || t.document.hidden || !t.actor) return false;
        if (t.actor.system?.attributes?.hp?.value === 0) return false;
        const d = t.document;
        // Shrink the rectangle slightly so a line that only grazes a neighbour's edge does not count.
        const inset = size * 0.1;
        const rect = { x: d.x + inset, y: d.y + inset, w: d.width * size - inset * 2, h: d.height * size - inset * 2 };
        return crossesRect(from, to, rect);
    });
}

// Ask TheRipper93's Auto-Cover (Levels Auto Cover) when it is installed. Its answer is only used when it is
// unambiguous (a word such as "half" or "three-quarters", or a level object). Anything else is logged and ignored,
// so the built-in measurement below is used instead.
const loggedLac = new Set();
function fromAutoCover(attacker, target) {
    const lac = game.modules.get('levelsautocover');
    if (!lac?.active || typeof lac.api?.calculateCover !== 'function') return null;
    let raw;
    try {
        raw = lac.api.calculateCover(attacker, target);
    } catch (err) {
        return null;
    }
    const key = JSON.stringify(raw instanceof Object ? Object.keys(raw) : raw);
    if (!loggedLac.has(key)) { // log each kind of answer once, so it can be matched properly
        loggedLac.add(key);
        console.log(`${MODULE_ID} | cover: Levels Auto Cover answered`, raw);
    }
    const word = typeof raw === 'string' ? raw
        : typeof raw?.label === 'string' ? raw.label
        : typeof raw?.id === 'string' ? raw.id
        : typeof raw?.name === 'string' ? raw.name : null;
    if (word !== null) {
        const w = word.toLowerCase();
        if (w.includes('total')) return LEVELS[3];
        if (w.includes('three')) return LEVELS[2];
        if (w.includes('half')) return LEVELS[1];
        if (w === '' || w.includes('none') || w.includes('no cover')) return LEVELS[0];
    }
    return null;
}

/** @returns {{ level: number, bonus: number, label: string }} */
function measure(attacker, target) {
    const none = LEVELS[0];
    if (!enabled() || !attacker || !target || !canvas?.ready) return none;
    const fromLac = fromAutoCover(attacker, target);
    if (fromLac) return fromLac;
    try {
        let best = null;
        for (const origin of corners(attacker)) {
            const targetCorners = corners(target);
            const wallLines = targetCorners.filter(c => wallBlocks(origin, c)).length;
            const creatureLines = targetCorners.some(c => creatureBlocks(origin, c, attacker, target));
            const walls = wallLines === 0 ? 0 : wallLines <= 2 ? 1 : wallLines === 3 ? 2 : 3;
            const level = Math.max(walls, creatureLines ? 1 : 0);
            if (!best || level < best.level) best = { level, wallLines };
            if (best.level === 0) break;
        }
        return LEVELS[best?.level ?? 0];
    } catch (err) {
        console.warn(`${MODULE_ID} | cover could not be measured`, err);
        return none;
    }
}

// AC bonus beyond what the target already has from a cover condition on its sheet.
function extraBonus(target, cover) {
    if (!cover.bonus || cover.bonus === Infinity) return cover.bonus;
    const already = Number(target.actor?.system?.attributes?.ac?.cover ?? 0);
    return Math.max(0, cover.bonus - already);
}

api.cover = { measure, extraBonus, enabled };
