/** Viewer settings, kept in this browser between visits. */

export interface Settings {
  liveTime: boolean;   // the sun and sky follow the clock; off: lighting holds at fixedHour
  fixedHour: number;   // 0..24, campus time
  liveWeather: boolean; // the sky follows the live weather; off: clear skies
  quality: 'auto' | 'high' | 'medium' | 'low';
}

const KEY = 'brookworld-settings';
const DEFAULTS: Settings = { liveTime: true, fixedHour: 12, liveWeather: true, quality: 'auto' };

export function loadSettings(): Settings {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return { ...DEFAULTS, ...s };
  } catch {
    return { ...DEFAULTS };
  }
}

function save(s: Settings) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode: settings last this visit */ }
}

const fmtHour = (h: number) => {
  const hh = Math.floor(h), mm = Math.round((h - hh) * 60);
  const am = hh < 12 || hh === 24;
  const h12 = ((hh + 11) % 12) + 1;
  return `${h12}:${String(mm).padStart(2, '0')} ${am ? 'AM' : 'PM'}`;
};

/** A gear button and its panel. `onChange` runs after every change; quality changes reload the page. */
export function buildSettingsPanel(root: HTMLElement, s: Settings, onChange: (s: Settings) => void) {
  const btn = document.createElement('button');
  btn.id = 'settingsBtn';
  btn.className = 'glass';
  btn.setAttribute('aria-label', 'Settings');
  btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
  root.appendChild(btn);

  const panel = document.createElement('div');
  panel.id = 'settings';
  panel.className = 'glass';
  root.appendChild(panel);
  btn.onclick = () => panel.classList.toggle('open');

  const h = document.createElement('h3');
  h.textContent = 'Settings';
  panel.appendChild(h);

  const toggle = (label: string, hint: string, get: () => boolean, set: (v: boolean) => void) => {
    const row = document.createElement('label');
    row.className = 'set-row';
    const text = document.createElement('div');
    const b = document.createElement('b'); b.textContent = label;
    const p = document.createElement('span'); p.textContent = hint;
    text.append(b, p);
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'switch';
    input.checked = get();
    input.onchange = () => { set(input.checked); save(s); onChange(s); refresh(); };
    row.append(text, input);
    panel.appendChild(row);
    return input;
  };

  toggle('Live time of day', 'Sun, sky and lights follow the clock', () => s.liveTime, (v) => (s.liveTime = v));

  // the hour to hold the lighting at, shown when live time of day is off
  const hourRow = document.createElement('div');
  hourRow.className = 'set-sub';
  const hourLabel = document.createElement('span');
  const hour = document.createElement('input');
  hour.type = 'range'; hour.min = '0'; hour.max = '23.75'; hour.step = '0.25'; hour.value = String(s.fixedHour);
  hour.setAttribute('aria-label', 'Hour to show');
  hour.oninput = () => { s.fixedHour = +hour.value; hourLabel.textContent = `Lighting at ${fmtHour(s.fixedHour)}`; save(s); onChange(s); };
  hourRow.append(hourLabel, hour);
  panel.appendChild(hourRow);

  toggle('Live weather', 'Clouds, rain, snow and fog as reported', () => s.liveWeather, (v) => (s.liveWeather = v));

  const qRow = document.createElement('label');
  qRow.className = 'set-row';
  const qText = document.createElement('div');
  const qb = document.createElement('b'); qb.textContent = 'Graphics quality';
  const qp = document.createElement('span'); qp.textContent = 'Lower is smoother on slow devices';
  qText.append(qb, qp);
  const sel = document.createElement('select');
  for (const [v, t] of [['auto', 'Auto'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']]) {
    const o = document.createElement('option'); o.value = v; o.textContent = t; sel.appendChild(o);
  }
  sel.value = s.quality;
  sel.onchange = () => {
    s.quality = sel.value as Settings['quality'];
    save(s);
    // the tier is chosen when the scene is built, so apply it with a reload
    const u = new URL(location.href);
    if (s.quality === 'auto') u.searchParams.delete('q'); else u.searchParams.set('q', s.quality);
    location.href = u.toString();
  };
  qRow.append(qText, sel);
  panel.appendChild(qRow);

  const refresh = () => {
    hourRow.style.display = s.liveTime ? 'none' : '';
    hourLabel.textContent = `Lighting at ${fmtHour(s.fixedHour)}`;
  };
  refresh();
}
