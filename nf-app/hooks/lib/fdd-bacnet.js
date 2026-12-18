const crypto = require('crypto');
const { siteEquipLabel } = require('./fdd-results.js');

const BACNET_NAME = (siteId, equipId) => {
  const full = `OFDD ${siteEquipLabel(siteId, equipId)} faults`;
  return full.length <= 64 ? full : `${full.slice(0, 54)}~${crypto.createHash('sha1').update(full).digest('hex').slice(0, 9)}`;
};

function bacnetPlan(results, existing, firstInstance) {
  const byEquip = new Map();   // "site\0equip" -> { site, equip, rules }
  for (const r of results) {
    if (!r.fault) continue;
    const k = `${r.site || ''}\0${r.equip}`;
    if (!byEquip.has(k)) byEquip.set(k, { site: r.site || '', equip: r.equip, rules: [] });
    if (r.value > 0 && !byEquip.get(k).rules.includes(r.rule)) byEquip.get(k).rules.push(r.rule);
  }
  const used = new Set(existing.map((o) => o.instance));
  const byName = new Map(existing.map((o) => [o.name, o.instance]));
  let next = firstInstance;
  const plan = [];
  for (const { site, equip, rules } of [...byEquip.values()].sort((a, b) => siteEquipLabel(a.site, a.equip).localeCompare(siteEquipLabel(b.site, b.equip)))) {
    const name = BACNET_NAME(site, equip);
    let instance = byName.get(name);
    const create = instance == null;
    if (create) {
      while (used.has(next)) next++;
      instance = next;
      used.add(next);
    }
    const description = rules.length ? `Open-FDD faults: ${rules.sort().join(', ')}` : 'Open-FDD: no faults';
    plan.push({ site, equip, name, instance, create, count: rules.length, description: description.slice(0, 250) });
  }
  return plan;
}

async function exportToBacnet(http, results, cfg, log) {
  const first = Number.isInteger(cfg.firstInstance) && cfg.firstInstance > 0 ? cfg.firstInstance : 1000;
  const { data } = await http.get('/api/v1/bacnet/local');
  const prop = (o, p) => {
    const v = ((o.props || []).find((x) => x.property === p) || {}).value || {};
    return v.characterString;
  };
  const existing = ((data && data.objects) || [])
    .filter((o) => o.objectId && o.objectId.objectType === 'OBJECT_ANALOG_VALUE')
    .map((o) => ({ instance: o.objectId.instance, name: prop(o, 'PROP_OBJECT_NAME') || '' }));
  const plan = bacnetPlan(results, existing, first);
  for (const p of plan) {
    const objectId = { objectType: 'OBJECT_ANALOG_VALUE', instance: p.instance };
    const pv = { property: 'PROP_PRESENT_VALUE', value: { real: p.count } };
    const desc = { property: 'PROP_DESCRIPTION', value: { characterString: p.description } };
    if (p.create) {
      await http.post('/api/v1/bacnet/local', { objectId, props: [
        { property: 'PROP_OBJECT_NAME', value: { characterString: p.name } },
        { property: 'PROP_UNITS', value: { enumerated: 95 } },            // no-units
        desc, pv] });
      log(`created BACnet av.${p.instance} ${p.name}`);
    } else {
      await http.patch('/api/v1/bacnet/local', { objectId, props: [pv, desc] });
    }
  }
  return plan.map((p) => ({ object: `av.${p.instance}`, name: p.name, faults: p.count }));
}

module.exports = { bacnetPlan, exportToBacnet, BACNET_NAME };
