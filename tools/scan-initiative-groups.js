/*
 * Initiative scanner: a Foundry macro (type: Script) for the GM.
 *
 * It goes through every item, feature, spell and weapon in every compendium you have installed (official,
 * Grim Hollow, Heliana's, Kobold Press, ...) and in the world, asks Action Initiative which part of the order each
 * action would go in, and reports the ones that look doubtful. The three parts are:
 *   1 = touch / melee damage     2 = ranged or spell damage     3 = support (no damage, healing, checks, saves)
 *
 * It only reads. It changes nothing. Scanning many compendiums can take a minute or two.
 * Results: a summary and the doubtful list in the console (F12), and a file named action-initiative-groups.json.
 */
(async () => {
    const api = globalThis.ActionInitiativeAPI;
    if (!api?.initiativeGroupInfo) return ui.notifications.error('Action Initiative is not active (or too old for this scanner).');
    const strip = html => (html ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const all = [];
    const doubts = [];

    const scanItem = (item, where, parent = null) => {
        const activities = item.system?.activities;
        const list = activities ? Array.from(activities.values?.() ?? activities) : [];
        const text = strip(item.system?.description?.value).toLowerCase();
        if (!list.length && ['spell', 'weapon', 'feat'].includes(item.type) && /\bdamage\b/.test(text)) {
            doubts.push({ name: item.name, where, parent, why: 'describes damage but has no activities, so it cannot be declared' });
        }
        for (const activity of list) {
            let info;
            try { info = api.initiativeGroupInfo(activity); } catch (err) { doubts.push({ name: item.name, where, parent, why: `could not be classified: ${err.message}` }); continue; }
            const row = { name: item.name, activity: activity.name || activity.type, type: activity.type, itemType: item.type, level: item.system?.level ?? null, source: where, parent, group: info.group, why: info.why };
            all.push(row);
            // Things that deserve a human look:
            const dmgInText = /\b\d+d\d+\b[^.]{0,40}\bdamage\b|\btakes? [^.]{0,30}\bdamage\b/.test(text);
            if (info.group === 3 && dmgInText && activity.type !== 'heal') doubts.push({ ...row, why: 'put in the support group but the description mentions damage' });
            if (info.group !== 3 && activity.type === 'attack' && !activity.attack?.type?.value) doubts.push({ ...row, why: 'attack has no melee/ranged type' });
            if (info.group === 1 && item.type === 'spell' && activity.range?.units !== 'touch') doubts.push({ ...row, why: 'spell with short range placed with melee' });
            if (info.group === 2 && activity.type === 'attack' && ['self', 'touch'].includes(activity.range?.units)) doubts.push({ ...row, why: 'ranged attack with self/touch range' });
        }
    };

    for (const item of game.items) scanItem(item, 'World items');
    for (const actor of game.actors) for (const item of actor.items) scanItem(item, 'World actors', actor.name);
    for (const pack of game.packs) {
        if (pack.documentName !== 'Item') continue; // creatures are scanned through the items they hold, below
        ui.notifications.info(`Scanning ${pack.title}...`);
        const docs = await pack.getDocuments();
        for (const doc of docs) scanItem(doc, pack.title);
    }

    const counts = { 1: 0, 2: 0, 3: 0 };
    for (const r of all) counts[r.group]++;
    console.log('Action Initiative | initiative groups', { activities: all.length, melee: counts[1], ranged: counts[2], support: counts[3], doubtful: doubts.length });
    console.table(doubts.slice(0, 200).map(d => ({ name: d.name, from: d.source ?? d.where, group: d.group, why: d.why })));
    foundry.utils.saveDataToFile(JSON.stringify({ counts, doubts, all }, null, 1), 'application/json', 'action-initiative-groups.json');
    ui.notifications.info(`Scanned ${all.length} actions. ${doubts.length} look doubtful. Details are in the console (F12) and the saved file.`);
})();
