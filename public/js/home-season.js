// Home scenes: the road and vehicles, or the store (paper-cut style), dressed for Christmas in season.
Object.assign(App, {
  // Which seasonal scene Home shows, if any. Settings → Store → Home screen
  // holiday scene (`home_season_theme`): auto = Christmas from 1 December to
  // 6 January on the store clock, christmas = always, off = never.
  // The scene Home draws: 'christmas' while the holiday scene is on, else
  // the everyday scene from Settings → Home Screen Scene (`home_scene`):
  // 'store' (the store, undecorated) or 'road' (the road and vehicles, the
  // default).
  _homeScene() {
    if (this._homeSeason()) return 'christmas';
    return this.settings?.home_scene === 'store' ? 'store' : 'road';
  },

  // home-land classes: store-scene lays out any store scene, holiday adds
  // the Christmas colours.
  _homeLandClass() {
    const sc = this._homeScene();
    return `home-land${sc === 'road' ? '' : ' store-scene'}${sc === 'christmas' ? ' holiday' : ''}`;
  },

  _homeSeason() {
    const mode = this.settings?.home_season_theme || 'auto';
    if (mode === 'off') return null;
    if (mode === 'christmas') return 'christmas';
    const md = this._homeSeasonDay();
    return md >= '12-01' || md <= '01-06' ? 'christmas' : null;
  },

  // Today's month-day ("12-03") on the store clock.
  _homeSeasonDay() {
    return (this._storeDay(new Date()) || new Date().toISOString().slice(0, 10)).slice(5, 10);
  },

  // A line under the greeting while the scene is up.
  _homeSeasonGreeting() {
    if (this._homeSeason() !== 'christmas') return '';
    const md = this._homeSeasonDay();
    return md >= '12-26' || md <= '01-06' ? 'Happy New Year!' : md === '12-24' || md === '12-25' ? 'Merry Christmas!' : "Season's greetings!";
  },

  // The name on the sign: the store name without "Ltd" and, when it's long,
  // just its first two words ("Total Tools Rental and Electrical Supplies
  // LTD" → "TOTAL TOOLS").
  _homeSignName() {
    let n = String(this.settings?.store_name || '').replace(/[,.\s]+(ltd|limited|inc|llc)\.?\s*$/i, '').trim();
    if (n.length > 14) n = n.split(/\s+/).slice(0, 2).join(' ');
    return this.escapeAttr(n.toUpperCase());
  },

  // The store as in the photo — green glass curtain wall in a charcoal frame,
  // a yellow side wing carrying the name, a boxed glass entrance, palms and a
  // parking lot — cut out of paper, with shoppers inside and out. festive
  // dresses it for Christmas: garlands with twinkling bulbs, a wreath over
  // the door, a tree, poinsettias, lit palms, ribboned lamp posts, a Santa
  // hat; without it the planters hold plain shrubs. Drawn 1000×330 and anchored bottom-right, so a
  // narrow card keeps the building and drops the lot on the left. The sky
  // phase (day/dusk/night…) relights the windows and bulbs through CSS.
  _homeStoreScene(festive) {
    const BULBS = ['#E53935', '#FFD54F', '#43A047', '#1E88E5', '#FB8C00', '#F06292'];
    // A sagging garland from (x1,y) to (x2,y) with a bulb at each dip.
    // (y2: the far end's height, for the sloping wing.)
    const garland = (x1, x2, y, swag = 7, span = 26, y2 = y) => {
      if (!festive) return '';
      const n = Math.max(1, Math.round((x2 - x1) / span)), w = (x2 - x1) / n;
      const at = x => y + (y2 - y) * (x - x1) / (x2 - x1);
      let d = `M${x1} ${y}`, bulbs = '';
      for (let i = 0; i < n; i++) {
        const a = x1 + i * w, b = a + w, m = a + w / 2;
        d += `Q${m} ${(at(m) + swag * 2).toFixed(1)} ${b} ${at(b).toFixed(1)}`;
        bulbs += `<circle class="hol-bulb" cx="${m.toFixed(1)}" cy="${(at(m) + swag).toFixed(1)}" r="2.6" fill="${BULBS[(i + Math.round(x1)) % BULBS.length]}" style="animation-delay:${((i * 0.37) % 1.6).toFixed(2)}s"/>`;
      }
      return `<path d="${d}" fill="none" stroke="#1B5E20" stroke-width="4.5" stroke-linecap="round"/><path d="${d}" fill="none" stroke="#2E7D32" stroke-width="2" stroke-dasharray="2 3" stroke-linecap="round"/>${bulbs}`;
    };
    // A person seen through the glass (paper silhouette, coat colour c).
    const shopper = (x, base, c, h = 26, skin = '#8D5524') => `<g class="hol-in">
      <rect x="${x - 5}" y="${base - h * .62}" width="10" height="${h * .62}" rx="4" fill="${c}"/>
      <circle cx="${x}" cy="${base - h * .62 - 5}" r="4.6" fill="${skin}"/></g>`;
    // Shelving with tools on it.
    const shelf = (x, y, w) => `<rect x="${x}" y="${y}" width="${w}" height="2" fill="#8D6E63"/>
      <rect x="${x + 3}" y="${y - 7}" width="7" height="7" rx="1" fill="#E53935"/><rect x="${x + 12}" y="${y - 9}" width="6" height="9" rx="1" fill="#FBC02D"/>
      <path d="M${x + 21} ${y}l3 -8h6l-2 5h3v3z" fill="#1E88E5"/><rect x="${x + w - 9}" y="${y - 6}" width="7" height="6" rx="1" fill="#43A047"/>`;
    const palm = (x, base, h, flip = 1) => {
      const top = base - h, lean = 14 * flip;
      const trunk = `M${x - 4} ${base}Q${x - 2 + lean * .3} ${base - h * .5} ${x + lean - 2} ${top}L${x + lean + 3} ${top}Q${x + 4 + lean * .3} ${base - h * .5} ${x + 4} ${base}Z`;
      const fx = x + lean, fy = top;
      const frond = (ang, len, c) => `<path d="M${fx} ${fy}q${len * .45} ${-len * .35} ${len} ${len * .12}q${-len * .5} ${-len * .12} ${-len} ${-len * .12}z" fill="${c}" transform="rotate(${ang} ${fx} ${fy})"/>`;
      const lights = !festive ? '' : Array.from({ length: Math.floor(h / 11) }, (_, i) => {
        const t = (i + .5) / Math.floor(h / 11), yy = base - t * h, xx = x + (lean * .3 + 0) * t * 1.4 * (t < .5 ? t * 2 : 1) * .9 + (i % 2 ? 3 : -3);
        return `<circle class="hol-bulb" cx="${xx.toFixed(1)}" cy="${yy.toFixed(1)}" r="2" fill="${BULBS[i % BULBS.length]}" style="animation-delay:${(i * .29 % 1.6).toFixed(2)}s"/>`;
      }).join('');
      return `<g class="hol-cut hol-palm"><path d="${trunk}" fill="#8D6E63"/>${Array.from({ length: Math.floor(h / 9) }, (_, i) => `<path d="M${x - 3 + lean * .3 * (i / (h / 9)) * 1.6} ${base - 6 - i * 9}h8" stroke="#6D4C41" stroke-width="1.4"/>`).join('')}${lights}
        <g class="hol-sway" style="transform-origin:${fx}px ${fy}px">${frond(-160, 46, '#2E7D32')}${frond(-120, 40, '#388E3C')}${frond(-200, 42, '#1B5E20')}${frond(-20, 46, '#2E7D32')}${frond(-60, 40, '#43A047')}${frond(20, 40, '#1B5E20')}${frond(-90, 30, '#388E3C')}
        <circle cx="${fx - 3}" cy="${fy + 4}" r="3.5" fill="#6D4C41"/><circle cx="${fx + 3}" cy="${fy + 5}" r="3.5" fill="#5D4037"/></g></g>`;
    };
    const lamp = (x, base) => `<g class="hol-cut"><circle class="hol-glow" cx="${x}" cy="${base - 62}" r="20" fill="url(#hol-lampglow)"/>
      <rect x="${x - 1.6}" y="${base - 58}" width="3.2" height="58" fill="#37474F"/><rect x="${x - 4}" y="${base - 4}" width="8" height="4" fill="#263238"/>
      ${festive ? [0, 1, 2, 3, 4].map(i => `<path d="M${x - 1.6} ${base - 52 + i * 10}l3.2 -4" stroke="#E53935" stroke-width="2"/>`).join('') : ''}
      <path d="M${x - 6} ${base - 58}h12l-2 -10h-8z" fill="#37474F"/><rect class="hol-lamp" x="${x - 4}" y="${base - 67}" width="8" height="8" fill="#FFE082"/><path d="M${x - 7} ${base - 67}h14l-7 -6z" fill="#263238"/>
      ${festive ? `<circle cx="${x}" cy="${base - 40}" r="5" fill="none" stroke="#2E7D32" stroke-width="3"/><path d="M${x - 3} ${base - 35}l3 -3l3 3" fill="#E53935"/>` : ''}</g>`;
    const car = (x, base, body, w = 78) => `<g class="hol-cut"><path d="M${x} ${base - 8}v-10q0 -5 6 -6l12 -2l12 -11q3 -2 8 -2h18q6 0 9 4l8 9l8 2q5 1 5 6v10z" transform="scale(${w / 78} 1) translate(${x * (78 / w - 1)} 0)" fill="${body}"/>
      <path d="M${x + 22} ${base - 27}l9 -9h15v9z M${x + 49} ${base - 36}h7l7 9h-14z" fill="#90CAF9" opacity=".85" transform="scale(${w / 78} 1) translate(${x * (78 / w - 1)} 0)"/>
      <circle cx="${x + w * .2}" cy="${base - 7}" r="7" fill="#263238"/><circle cx="${x + w * .2}" cy="${base - 7}" r="3" fill="#B0BEC5"/>
      <circle cx="${x + w * .8}" cy="${base - 7}" r="7" fill="#263238"/><circle cx="${x + w * .8}" cy="${base - 7}" r="3" fill="#B0BEC5"/></g>`;
    const poinsettia = (x, y) => festive
      ? `<g>${[0, 72, 144, 216, 288].map(a => `<path d="M${x} ${y}l2 -7l-2 -3l-2 3z" fill="#D32F2F" transform="rotate(${a} ${x} ${y})"/>`).join('')}<circle cx="${x}" cy="${y}" r="1.4" fill="#FFD54F"/></g>`
      : `<circle cx="${x}" cy="${y}" r="5" fill="#388E3C"/><circle cx="${x + 1}" cy="${y - 2}" r="1.3" fill="#FFD54F"/>`;
    const planter = (x, base, w) => `<g class="hol-cut"><rect x="${x}" y="${base - 12}" width="${w}" height="12" fill="#BDBDBD"/><rect x="${x - 2}" y="${base - 14}" width="${w + 4}" height="3" fill="#9E9E9E"/>
      <path d="M${x + 2} ${base - 13}q${w / 4} -10 ${w / 2} -4q${w / 4} -8 ${w / 2 - 4} 4z" fill="#2E7D32"/>${Array.from({ length: Math.max(2, Math.round(w / 12)) }, (_, i) => poinsettia(x + 6 + i * ((w - 12) / Math.max(1, Math.round(w / 12) - 1)), base - 17 - (i % 2) * 3)).join('')}</g>`;
    const tree = (x, base) => !festive ? '' : `<g class="hol-cut"><rect x="${x - 3}" y="${base - 10}" width="6" height="10" fill="#6D4C41"/><rect x="${x - 9}" y="${base - 6}" width="18" height="6" fill="#C62828"/>
      <path d="M${x} ${base - 62}l15 22h-6l12 18h-7l13 14h-54l13 -14h-7l12 -18h-6z" fill="#2E7D32"/>
      <path d="M${x - 13} ${base - 30}q13 6 27 -2M${x - 19} ${base - 15}q19 7 38 -2" fill="none" stroke="#FFD54F" stroke-width="1.6"/>
      ${[[-6, -44], [5, -36], [-10, -24], [9, -22], [-15, -12], [0, -16], [14, -11]].map(([dx, dy], i) => `<circle class="hol-bulb" cx="${x + dx}" cy="${base + dy}" r="2.4" fill="${BULBS[i % BULBS.length]}" style="animation-delay:${(i * .41 % 1.6).toFixed(2)}s"/>`).join('')}
      <path class="hol-star" d="M${x} ${base - 71}l2.4 5h5.4l-4.3 3.3l1.7 5.2l-5.2 -3.2l-5.2 3.2l1.7 -5.2l-4.3 -3.3h5.4z" fill="#FFD54F" style="transform-origin:${x}px ${base - 65}px"/></g>`;

    // ── The building ───────────────────────────────────────────────────────
    const G = 230; // ground line
    const L = 598, R = 930, T = 96; // front face
    const cols = 8, cw = (R - L - 8) / cols;
    const rows = [[T + 32, T + 70], [T + 76, G]]; // upper floor, ground floor (double height like the photo)
    const panes = rows.map(([y1, y2], ri) => Array.from({ length: cols }, (_, ci) => {
      const x = L + 4 + ci * cw;
      return `<rect class="hol-room" x="${x + 2}" y="${y1}" width="${cw - 4}" height="${y2 - y1}"/>`;
    }).join('')).join('');
    // Inside: tool shelving and shoppers on both floors.
    const inside = [
      ...Array.from({ length: cols }, (_, ci) => shelf(L + 7 + ci * cw, rows[0][1] - 10, cw - 10)),
      ...Array.from({ length: cols }, (_, ci) => ci === 2 || ci === 3 ? '' : shelf(L + 7 + ci * cw, rows[1][0] + 24, cw - 10) + shelf(L + 7 + ci * cw, rows[1][0] + 46, cw - 10)),
      shopper(L + 30, rows[0][1] - 2, '#C62828', 22), shopper(L + 140, rows[0][1] - 2, '#1565C0', 20, '#C68642'), shopper(L + 262, rows[0][1] - 2, '#6A1B9A', 22),
      shopper(L + 50, G - 4, '#2E7D32', 30), shopper(L + 72, G - 4, '#F9A825', 26, '#C68642'), shopper(L + 190, G - 4, '#AD1457', 30, '#5D4037'),
      shopper(L + 232, G - 4, '#37474F', 28), shopper(L + 300, G - 4, '#EF6C00', 30, '#C68642'),
    ].join('');
    const mullions = [
      ...Array.from({ length: cols + 1 }, (_, ci) => `<rect x="${L + 3 + ci * cw}" y="${T + 30}" width="3" height="${G - T - 30}" fill="#2B3035"/>`),
      `<rect x="${L}" y="${rows[0][1]}" width="${R - L}" height="6" fill="#2B3035"/>`,
      ...rows.map(([y1, y2]) => `<rect x="${L}" y="${y1 + (y2 - y1) * .5}" width="${R - L}" height="1.2" fill="#2B3035" opacity=".6"/>`),
    ].join('');
    // Diagonal glints on the glass (stronger by day, CSS).
    const glints = [[L + 20, 70], [L + 120, 50], [L + 230, 80]].map(([x, w]) => `<path class="hol-glint" d="M${x} ${G}L${x + 90} ${T + 30}h${w * .5}L${x + w * .5} ${G}z" fill="#fff"/>`).join('');
    const name = this._homeSignName();
    // Left wing in perspective: yellow band with the name, glass below.
    const WL = 486, wTop = T + 22, slope = (wTop - T) / (L - WL);
    const wingY = x => wTop - (x - WL) * slope;
    const wingPanes = Array.from({ length: 4 }, (_, i) => {
      const x1 = WL + 4 + i * 27, x2 = x1 + 23;
      return `<path class="hol-room" d="M${x1} ${wingY(x1) + 46}L${x2} ${wingY(x2) + 46}V${G}H${x1}z"/>`;
    }).join('');
    const building = `
      <g class="hol-cut">
        <path d="M${WL} ${wTop}L${L} ${T}V${G}H${WL}z" fill="#2F3439"/>
        <path d="M${WL} ${wTop}L${L} ${T}v40L${WL} ${wTop + 40}z" fill="#F4C20D"/>
        <path d="M${WL} ${wTop}L${L} ${T}v4L${WL} ${wTop + 4}z" fill="#C79A00"/>
        <text x="${WL + 8}" y="${wTop + 22}" transform="skewY(${(-Math.atan(slope) * 180 / Math.PI).toFixed(2)})" transform-origin="${WL} ${wTop}" font-family="Georgia,'Times New Roman',serif" font-style="italic" font-weight="700" font-size="${name.length > 11 ? 12 : 15}" fill="#1A237E" textLength="${name ? 96 : 0}" lengthAdjust="spacingAndGlyphs">${name}</text>
        ${[['#E53935', 0], ['#1565C0', 30], ['#E53935', 60]].map(([c, dx]) => `<rect x="${WL + 14 + dx}" y="${wingY(WL + 14 + dx) + 28}" width="18" height="7" fill="${c}" transform="skewY(${(-Math.atan(slope) * 180 / Math.PI).toFixed(2)})" transform-origin="${WL + 14 + dx} ${wingY(WL + 14 + dx) + 28}"/>`).join('')}
        ${wingPanes}
        <path class="hol-glass" d="M${WL} ${wTop + 44}L${L} ${T + 44}V${G}H${WL}z"/>
        ${[0, 1, 2, 3, 4].map(i => { const x = WL + 2 + i * 27; return `<path d="M${x} ${wingY(x) + 44}V${G}" stroke="#2B3035" stroke-width="3"/>`; }).join('')}
        ${garland(WL, L, wTop + 41, 5, 22, T + 41)}
      </g>
      <g class="hol-cut">
        <rect x="${L}" y="${T}" width="${R - L}" height="${G - T}" fill="#2F3439"/>
        <rect x="${L}" y="${T}" width="${R - L}" height="28" fill="#3A4046"/>
        <rect x="${L}" y="${T}" width="${R - L}" height="3" fill="#24292D"/>
        ${panes}
        ${inside}
        <rect class="hol-glass" x="${L + 4}" y="${T + 30}" width="${R - L - 8}" height="${G - T - 30}"/>
        ${glints}
        ${mullions}
        ${garland(L, R, T + 28, 6, 30)}
        ${garland(L, R, rows[0][1] + 6, 6, 30)}
      </g>`;
    // Entrance box (dark grey, glass doors), with a wreath at Christmas.
    const E1 = 700, E2 = 790, ET = 176;
    const entrance = `<g class="hol-cut">
        <rect x="${E1 - 6}" y="${ET}" width="${E2 - E1 + 12}" height="${G - ET}" fill="#3B4147"/>
        <rect x="${E1 - 8}" y="${ET - 4}" width="${E2 - E1 + 16}" height="8" fill="#2B3035"/>
        <rect class="hol-door" x="${E1 + 6}" y="${ET + 14}" width="${E2 - E1 - 12}" height="${G - ET - 14}"/>
        <path d="M${(E1 + E2) / 2} ${ET + 14}V${G}" stroke="#2B3035" stroke-width="2.5"/>
        ${shopper((E1 + E2) / 2 - 14, G - 2, '#00838F', 30)}
        <rect class="hol-glass" x="${E1 + 6}" y="${ET + 14}" width="${E2 - E1 - 12}" height="${G - ET - 14}" style="opacity:.25"/>
        ${festive ? `<circle cx="${(E1 + E2) / 2}" cy="${ET + 4}" r="11" fill="none" stroke="#2E7D32" stroke-width="6"/>
        <circle cx="${(E1 + E2) / 2}" cy="${ET + 4}" r="11" fill="none" stroke="#1B5E20" stroke-width="2" stroke-dasharray="2 4"/>
        ${[0, 60, 120, 180, 240, 300].map((a, i) => `<circle class="hol-bulb" cx="${((E1 + E2) / 2 + 11 * Math.cos(a * Math.PI / 180)).toFixed(1)}" cy="${(ET + 4 + 11 * Math.sin(a * Math.PI / 180)).toFixed(1)}" r="1.8" fill="${BULBS[i]}" style="animation-delay:${i * .3}s"/>`).join('')}
        <path d="M${(E1 + E2) / 2} ${ET + 14}l-6 -4v8zM${(E1 + E2) / 2} ${ET + 14}l6 -4v8z" fill="#C62828"/><path d="M${(E1 + E2) / 2 - 2} ${ET + 15}l-4 10M${(E1 + E2) / 2 + 2} ${ET + 15}l4 10" stroke="#C62828" stroke-width="2.4"/>` : ''}
      </g>`;
    const BAY = 96, BAY0 = 4, BAYS = 4; // parking bays: width, first line, count
    // Parking lot: bays with yellow lines, the curb, a few cars.
    const lot = `
      <rect x="0" y="${G}" width="1000" height="${330 - G}" fill="var(--hol-ground)"/>
      <rect x="0" y="${G}" width="1000" height="5" fill="var(--hol-curb)"/>
      ${Array.from({ length: BAYS + 1 }, (_, i) => `<path d="M${BAY0 + i * BAY} ${G + 10}l-8 40" stroke="#F4C20D" stroke-width="3.5" opacity=".85"/>`).join('')}
      <path d="M0 ${G + 66}H1000" stroke="#F4C20D" stroke-width="3" stroke-dasharray="40 24" opacity=".7"/>`;
    // One car per bay, centred between its lines (bay 2 left free); drawn
    // on their own layer in front of the walkers, so people pass behind them.
    const cars = [[0, '#ECEFF1'], [1, '#C62828'], [3, '#B0BEC5']].map(([b, c]) => car(BAY0 + b * BAY + (BAY - 78) / 2 - 4, G + 44, c)).join('');

    const scene = `
      <svg class="hol-scene" viewBox="0 0 1000 330" preserveAspectRatio="xMaxYMax slice" aria-hidden="true">
        <defs>
          <radialGradient id="hol-lampglow"><stop offset="0" stop-color="#FFE9A8" stop-opacity=".9"/><stop offset="1" stop-color="#FFE9A8" stop-opacity="0"/></radialGradient>
          <radialGradient id="hol-floorglow" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="var(--hol-glow-c)" stop-opacity=".75"/><stop offset="1" stop-color="var(--hol-glow-c)" stop-opacity="0"/></radialGradient>
          <linearGradient id="hol-haze" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--hol-haze)" stop-opacity="0"/><stop offset="1" stop-color="var(--hol-haze)" stop-opacity=".55"/></linearGradient>
        </defs>
        <path d="M0 170 C 90 110 160 120 250 140 S 420 90 520 120 S 700 80 820 110 S 940 90 1000 105 V 330 H 0 Z" fill="var(--hill-far)"/>
        <path d="M0 196 C 120 160 230 182 330 172 S 520 150 640 176 S 860 158 1000 172 V 330 H 0 Z" fill="var(--hill-near)"/>
        <rect x="0" y="80" width="1000" height="${G - 80}" fill="url(#hol-haze)"/>
        ${lot}
        <ellipse cx="${(L + R) / 2 - 40}" cy="${G + 4}" rx="290" ry="26" fill="url(#hol-floorglow)"/>
        ${palm(440, G + 2, 118, -1)}
        ${building}
        ${entrance}
        ${planter(L + 10, G + 2, 62)}${planter(E2 + 56, G + 2, 56)}
        ${tree(E2 + 28, G + 2)}
        ${lamp(470, G + 6)}${lamp(L - 18, G + 6)}${lamp(190, G + 6)}
        ${palm(965, G + 2, 132, 1)}
        ${palm(158, G + 2, 104, 1)}
      </svg>`;
    // Shoppers strolling across the front, with bags, a ladder or a toolbox.
    const walker = (coat, legs, skin, extra, hat = '') => `<svg viewBox="0 0 34 64">
      <g class="hol-legs"><path class="l1" d="M15 40v22" stroke="${legs}" stroke-width="4.5" stroke-linecap="round"/><path class="l2" d="M19 40v22" stroke="${legs}" stroke-width="4.5" stroke-linecap="round"/></g>
      <rect x="10" y="17" width="14" height="25" rx="5" fill="${coat}"/><circle cx="17" cy="10" r="6.5" fill="${skin}"/>${hat}${extra}</svg>`;
    const bag = (c, x = 22) => `<rect x="${x}" y="33" width="10" height="12" rx="1.5" fill="${c}"/><path d="M${x + 2} 33q3 -5 6 0" fill="none" stroke="${c}" stroke-width="1.4"/>`;
    const santa = `<path d="M10.5 8q6.5 -9 13 0z" fill="#D32F2F"/><circle cx="25" cy="5" r="2" fill="#fff"/><rect x="10" y="7" width="14" height="2.6" rx="1.3" fill="#fff"/>`;
    const walkers = [
      [walker('#2E7D32', '#283593', '#8D5524', bag('#C62828') + '<path d="M10 22h14" stroke="#FDD835" stroke-width="3"/>'), 1, 54, 0],
      [walker('#C62828', '#37474F', '#C68642', bag('#2E7D32', 1), festive ? santa : ''), -1, 62, -21],
      [walker('#F9A825', '#455A64', '#5D4037', '<path d="M24 6l-6 52M30 8l-6 52M23 16h6M22 26h6M21 36h6M20 46h6" stroke="#B0BEC5" stroke-width="2"/>'), 1, 70, -40],
      [walker('#1565C0', '#212121', '#8D5524', '<rect x="22" y="36" width="11" height="8" rx="1" fill="#E53935"/><path d="M24 36v-3h7v3" fill="none" stroke="#424242" stroke-width="1.5"/>'), -1, 58, -9],
    ];
    const carLayer = `<svg class="hol-scene" viewBox="0 0 1000 330" preserveAspectRatio="xMaxYMax slice" aria-hidden="true">${cars}</svg>`;
    // Two rows on the pavement: the near row (lower down) is drawn over the
    // far row, which is a little smaller; the parked cars go over both.
    return `${scene}${walkers.map(([svg, dir, dur, delay], i) => {
      const far = i % 2;
      return `<div class="hol-walker ${dir < 0 ? 'left' : ''}" style="animation-duration:${dur}s;animation-delay:${delay}s;bottom:${far ? 170 : 160}px;z-index:${far ? 1 : 2};${far ? 'width:19px;height:37px' : ''}">${svg}</div>`;
    }).join('')}${carLayer.replace('class="hol-scene"', 'class="hol-scene hol-cars"')}`;
  },
});
