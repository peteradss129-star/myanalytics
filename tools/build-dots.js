// Builds public/img/world-dots.svg (a dotted world map for the landing page hero) from public/world.json,
// and prints where some cities land on it, in percent. Run: node tools/build-dots.js (needs Playwright).
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const W = 1000;
const A1 = 1.340264, A2 = -0.081106, A3 = 0.000893, A4 = 0.003796, M = Math.sqrt(3) / 2;
function project([lon, lat]) {
  const l = (lon * Math.PI) / 180, p = (lat * Math.PI) / 180;
  const t = Math.asin(M * Math.sin(p)), t2 = t * t, t6 = t2 * t2 * t2;
  return [(l * Math.cos(t)) / (M * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2))), t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2))];
}
const [xMax] = project([180, 0]);
const scale = W / (2 * xMax);
const yTop = project([0, 84])[1];
const toXY = c => { const [x, y] = project(c); return [(x + xMax) * scale, (yTop - y) * scale]; };

(async () => {
  const world = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'world.json'), 'utf8'));
  const b = await chromium.launch(); const p = await b.newPage();
  const STEP = 9;
  const dots = await p.evaluate(({ world, STEP }) => {
    const c = document.createElement('canvas'); c.width = world.w; c.height = world.h;
    const ctx = c.getContext('2d'); ctx.fillStyle = '#000';
    for (const [, , d] of world.countries) ctx.fill(new Path2D(d));
    const img = ctx.getImageData(0, 0, c.width, c.height).data, out = [];
    for (let y = STEP / 2; y < c.height; y += STEP) for (let x = STEP / 2; x < c.width; x += STEP) {
      if (img[(Math.round(y) * c.width + Math.round(x)) * 4 + 3] > 0) out.push([x, y]);
    }
    return out;
  }, { world, STEP });
  await b.close();
  const d = dots.map(([x, y]) => `M${x} ${y}h0`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${world.w} ${world.h}"><path d="${d}" stroke="#000" stroke-width="5.4" stroke-linecap="round"/></svg>\n`;
  fs.writeFileSync(path.join(__dirname, '..', 'public', 'img', 'world-dots.svg'), svg);
  console.log(`${dots.length} dots, ${svg.length} bytes`);
  const cities = { Mumbai: [72.88, 19.08], Delhi: [77.21, 28.61], Bengaluru: [77.59, 12.97], London: [-0.13, 51.51], 'New York': [-74.0, 40.71],
    'San Francisco': [-122.42, 37.77], Berlin: [13.4, 52.52], Singapore: [103.82, 1.35], Dubai: [55.27, 25.2], Sydney: [151.21, -33.87],
    'São Paulo': [-46.63, -23.55], Tokyo: [139.69, 35.69], Toronto: [-79.38, 43.65], Lagos: [3.38, 6.52], Jaipur: [75.79, 26.91] };
  for (const [n, c] of Object.entries(cities)) { const [x, y] = toXY(c); console.log(n, (x / world.w * 100).toFixed(1), (y / world.h * 100).toFixed(1)); }
})();
