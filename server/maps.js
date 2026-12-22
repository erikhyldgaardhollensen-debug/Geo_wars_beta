'use strict';
// Country lists for each game mode, read from the same files the browser draws.
const fs = require('fs');
const path = require('path');

const CONTINENTS = ['EU', 'AS', 'AF', 'NA', 'SA', 'OC'];
const MODES = ['modern', 'y1935', 'ww1', 'postwar'];

const countries = {};
for (const mode of MODES) {
  const topo = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'maps', mode + '.json'), 'utf8'));
  countries[mode] = new Map(
    topo.objects.countries.geometries
      .map((g) => g.properties)
      .filter((p) => p.id !== '_n')
      .map((p) => [p.id, { id: p.id, name: p.name, continents: p.c, sovereign: !!p.s }])
  );
}

/** Every country a player may pick or guess under these settings. */
function pool(settings) {
  const out = new Map();
  for (const c of countries[settings.mode].values()) {
    if (!settings.territories && !c.sovereign) continue;
    if (c.continents.some((k) => settings.continents.includes(k))) out.set(c.id, c);
  }
  return out;
}

module.exports = { CONTINENTS, MODES, countries, pool };
