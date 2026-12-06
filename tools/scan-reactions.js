/*
 * Reaction scanner: a Foundry macro (type: Script) for the GM.
 *
 * It lists every item, feature and spell that has an activity set to the "Reaction" activation, across
 * every compendium you have installed (official, Grim Hollow, Heliana's, Kobold Press, ...) and across the
 * world's own items and actors. It saves the list to a file (action-initiative-reactions.json) and prints
 * a summary to the console (F12), so we can see which reactions exist and how to automate them.
 *
 * It only reads. It changes nothing. Scanning many compendiums can take a minute.
 */
(async () => {
    const out = [];
    const strip = html => (html ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

    const guess = text => {
        const t = text.toLowerCase();
        const tags = [];
        if (/add(s|ing)? .*(to|on) the (attack|roll)|subtract|reduce .*(attack|roll)|cutting words|-\d+ to the/.test(t)) tags.push('changes-a-roll');
        if (/ac (increases|bonus)|\+\d+ (bonus )?to (ac|armor class)|armor class (increases|bonus)/.test(t)) tags.push('raises-AC');
        if (/disadvantage on the (attack|triggering)|impose disadvantage/.test(t)) tags.push('imposes-disadvantage');
        if (/reduce(s|d)? the damage|half the damage|resistance to the (triggering )?damage|damage .* reduced/.test(t)) tags.push('reduces-damage');
        if (/counterspell|interrupt|negate|cancel|fails and has no effect/.test(t)) tags.push('cancels-something');
        if (/reroll|re-roll|roll again|replace (the|that) (roll|die)/.test(t)) tags.push('rerolls');
        if (/opportunity attack|melee attack against|make a (melee|weapon) attack/.test(t)) tags.push('makes-an-attack');
        if (/(teleport|move|shift|step)( up to)?/.test(t)) tags.push('moves');
        if (/fire|cold|lightning|necrotic|radiant|psychic|force|thunder|acid|poison/.test(t) && /takes|damage/.test(t)) tags.push('deals-damage');
        return tags;
    };

    const scanItem = (item, where, parent = null) => {
        const activities = item.system?.activities;
        const list = activities ? Array.from(activities.values?.() ?? activities) : [];
        for (const activity of list) {
            if (activity.activation?.type !== 'reaction') continue;
            const text = strip(item.system?.description?.value);
            out.push({
                name: item.name,
                activity: activity.name || activity.type,
                activityType: activity.type,
                itemType: item.type,
                belongsTo: parent,
                source: where,
                trigger: strip(activity.activation?.condition),
                level: item.system?.level ?? null,
                tags: guess(`${activity.activation?.condition ?? ''} ${text}`),
                description: text.slice(0, 400)
            });
        }
    };

    // The world's own items and actors
    for (const item of game.items) scanItem(item, 'World items');
    for (const actor of game.actors) for (const item of actor.items) scanItem(item, 'World actors', actor.name);

    // Every compendium
    for (const pack of game.packs) {
        if (!['Item', 'Actor'].includes(pack.documentName)) continue;
        ui.notifications.info(`Scanning ${pack.title}...`);
        const docs = await pack.getDocuments();
        for (const doc of docs) {
            if (pack.documentName === 'Item') scanItem(doc, pack.title);
            else for (const item of doc.items) scanItem(item, pack.title, doc.name);
        }
    }

    out.sort((a, b) => a.name.localeCompare(b.name));
    console.table(out.map(o => ({ name: o.name, from: o.source, belongsTo: o.belongsTo, tags: o.tags.join(', ') })));
    console.log(`Reaction scan: ${out.length} reactions found`, out);
    saveDataToFile(JSON.stringify(out, null, 2), 'application/json', 'action-initiative-reactions.json');
    ui.notifications.info(`Reaction scan finished: ${out.length} reactions found. A file was downloaded.`);
})();
