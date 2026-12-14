// Builds public/world.json (country outlines as SVG paths) from Natural Earth's
// public-domain 1:110m countries GeoJSON:
//   curl -LO https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_admin_0_countries.geojson
//   node tools/build-world.js ne_110m_admin_0_countries.geojson
// Projection: Equal Earth (Šavrič, Patterson & Jenny, 2018), so country areas stay true.
const fs = require('node:fs');
const path = require('node:path');

const W = 1000;
const A1 = 1.340264, A2 = -0.081106, A3 = 0.000893, A4 = 0.003796, M = Math.sqrt(3) / 2;
function project([lon, lat]) {
  const l = (lon * Math.PI) / 180, p = (lat * Math.PI) / 180;
  const t = Math.asin(M * Math.sin(p)), t2 = t * t, t6 = t2 * t2 * t2;
  const x = (l * Math.cos(t)) / (M * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2)));
  const y = t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2));
  return [x, y];
}
const [xMax] = project([180, 0]);
const scale = W / (2 * xMax);
const yTop = project([0, 84])[1];      // crop the empty Arctic above Greenland
const yBottom = project([0, -57])[1];  // and everything south of Tierra del Fuego
const H = Math.round((yTop - yBottom) * scale);
const toXY = c => { const [x, y] = project(c); return [(x + xMax) * scale, (yTop - y) * scale]; };

function ringPath(ring) {
  let d = '', last = '';
  for (const c of ring) {
    const [x, y] = toXY(c);
    const pt = x.toFixed(1) + ',' + y.toFixed(1);
    if (pt === last) continue;
    d += (d ? 'L' : 'M') + pt;
    last = pt;
  }
  return d + 'Z';
}

const src = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const countries = [];
for (const f of src.features) {
  const p = f.properties;
  let iso = p.ISO_A2_EH !== '-99' ? p.ISO_A2_EH : p.ISO_A2;
  if (iso === 'AQ') continue;                 // Antarctica has no visitors
  if (!/^[A-Z]{2}$/.test(iso)) iso = '';     // disputed areas: drawn, never filled
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  const d = polys.map(poly => poly.map(ringPath).join('')).join('');
  countries.push([iso, p.NAME, d]);
}
const out = path.join(__dirname, '..', 'public', 'world.json');
fs.writeFileSync(out, JSON.stringify({ w: W, h: H, countries }));
console.log(`wrote ${out}: ${countries.length} countries, ${W}x${H}, ${fs.statSync(out).size} bytes`);
