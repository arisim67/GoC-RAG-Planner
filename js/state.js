// js/state.js
// Shared app state (servers, active server), server factory, and saving to / loading from the browser.

import { getMapData } from './maps/index.js';

// 15 guild colors, picked to be clearly distinct from each other on the dark background
// (every pair is at least ~11 apart in CIEDE2000 color difference) and clear of the themes' own colors:
// the status red and coral, the OK green, the titles' gold and cream, and each theme's accent. The guild
// limit is GUILD_COLORS.length, so no two guilds on a server ever share a color.
export const GUILD_COLORS = [
  '#abf95f',
  '#ed7ef8',
  '#25d2fc',
  '#fc9e47',
  '#fab6b9',
  '#0af2cd',
  '#fbd509',
  '#b4c0ff',
  '#b2b77b',
  '#f6c4f9',
  '#27d271',
  '#bfedbd',
  '#65c3c0',
  '#f48aba',
  '#b9cb11',
];
export const MAX_GUILDS = GUILD_COLORS.length;

// First palette color not already used by a guild on this server
// (falls back to cycling the palette only if every color is taken).
export function nextGuildColor(guilds) {
  const used = new Set(guilds.map(g => (g.color || '').toLowerCase()));
  return GUILD_COLORS.find(c => !used.has(c)) || GUILD_COLORS[guilds.length % GUILD_COLORS.length];
}

// servers: every planning server (one per tab). activeId: id of the tab being shown.
// Kept on one object because other modules reassign them (state.servers = ...), which a plain
// exported `let` would not allow.
export const state = {
  servers: [],
  activeId: null,
};

export function getSrv(id) {
  return state.servers.find(s => s.id === id);
}
export function activeSrv() {
  return getSrv(state.activeId);
}

export function numDays(srv) {
  if (!srv.endDate || !srv.startDate) return srv.mode === 'goc' ? 12 : 6;
  const ms = new Date(srv.endDate) - new Date(srv.startDate);
  return Math.max(1, Math.round(ms / 86400000) + 1);
}

export function numDisplayDays(srv) {
  return numDays(srv) + 1;
}

// Game of Claws: how many guilds start with 2 towns on each map (the next guild starts with 1 and the
// rest with none). Maps not listed here use 8.
export const GOC_TWO_TOWNS = { forest: 8, wetland: 6, snowfield: 8, woodlands: 5, badlands: 8 };

// How many guilds a new server starts with: Ragnarok always has 4; in Game of Claws it is the guilds
// that start with towns on the map (the two-town guilds plus the one that starts with 1).
export const defaultGuildCount = (mode, mapKey) => (mode === 'ragnarok' ? 4 : (GOC_TWO_TOWNS[mapKey] ?? 8) + 1);

export function mkSrv(name, mode, mapKey, startDate, endDate) {
  const mapData = getMapData(mode, mapKey);
  const defGuilds = Array.from({ length: defaultGuildCount(mode, mapKey) }, (_, i) => `Guild ${i + 1}`);
  const guilds = defGuilds.map((n, i) => ({
    id: 'g' + i,
    name: n,
    color: GUILD_COLORS[i],
    basePoints: 0,
    baseLv3: 0,
    baseLv2: 0,
  }));
  const days = 6;
  const plan = {};
  for (let d = 0; d < 14; d++) {
    plan[d] = {};
    for (const k of mapData.kingdoms) plan[d][k.id] = '';
  }
  return {
    id: 's' + Date.now() + '_' + Math.random().toString(36).slice(2),
    name,
    mode,
    mapKey,
    startDate,
    endDate,
    guilds,
    plan,
    notes: '',
  };
}

// Runs after every save (js/versions.js uses it to keep version history).
let afterSave = null;
export function setAfterSave(fn) {
  afterSave = fn;
}

// The servers as this tab last wrote or read them, to notice when another tab has saved since.
let lastStored = null;

export function save() {
  try {
    const data = JSON.stringify({ servers: state.servers, activeId: state.activeId });
    localStorage.setItem('goc_v3', data);
    lastStored = data;
    if (afterSave) afterSave();
    const ss = document.getElementById('save-status');
    if (ss) {
      ss.textContent = 'Saving...';
      ss.style.color = 'var(--accent-ink)';
      clearTimeout(window.saveTimer);
      window.saveTimer = setTimeout(() => {
        const s = activeSrv();
        // Only show "Cloud Linked" once the server has been saved to or synced from the cloud
        if (s && s.cloudSynced && !s.isViewOnly && unsavedToCloud(s)) {
          ss.innerHTML =
            '☁️ <b style="color:#6baff5">Cloud Linked</b> &nbsp;·&nbsp; ✓ Saved locally, not in the cloud yet';
        } else if (s && s.cloudSynced) {
          ss.innerHTML = '☁️ <b style="color:#6baff5">Cloud Linked</b> &nbsp;·&nbsp; ✓ Saved locally';
        } else {
          ss.innerHTML = '✓ Saved to browser';
        }
        ss.style.color = 'var(--text3)';
      }, 800);
    }
  } catch (e) {}
}

export function load() {
  try {
    const r = localStorage.getItem('goc_v3');
    lastStored = r;
    if (r) {
      const d = JSON.parse(r);
      state.servers = (d.servers || []).filter(x => !x.isTutorial);
      state.activeId = d.activeId || null;
      if (!state.servers.find(x => x.id === state.activeId)) state.activeId = state.servers[0]?.id || null;
    }
  } catch (e) {}
}

// Another tab of the planner saved since this one last saved or loaded: take its servers, so this tab
// never saves an older copy over them. Keeps this tab's own server tab and its tutorial server.
// Returns true if anything changed.
export function reloadIfChangedElsewhere() {
  let r;
  try {
    r = localStorage.getItem('goc_v3');
  } catch (e) {
    return false;
  }
  if (!r || r === lastStored) return false;
  try {
    const d = JSON.parse(r);
    const tutorial = state.servers.filter(x => x.isTutorial);
    state.servers = (d.servers || []).filter(x => !x.isTutorial).concat(tutorial);
    if (!state.servers.find(x => x.id === state.activeId)) state.activeId = d.activeId || state.servers[0]?.id || null;
    lastStored = r;
    return true;
  } catch (e) {
    return false;
  }
}

// ── Cloud copies ──────────────────────────────────────────────────
// Each cloud save is stamped with the time the cloud stored it (savedAt, set by cloud-worker). A server
// here remembers which cloud save it matches (cloudSavedAt) and what it looked like then (cloudHash), so
// the app can tell changes not saved to the cloud yet from a newer cloud copy saved somewhere else.

// Fields about this device rather than the plan: they don't count as a change.
const LOCAL_ONLY = new Set([
  'cloudSynced',
  'cloudSavedAt',
  'cloudHash',
  'savedAt',
  'isViewOnly',
  'msgGuild',
  'showMidEvent',
  'undoPlan',
  'undoBase',
]);

export function planHash(srv) {
  const text = JSON.stringify(srv, function (k, v) {
    return this === srv && LOCAL_ONLY.has(k) ? undefined : v; // top-level fields only
  });
  let h = 2166136261; // FNV-1a
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + text.length.toString(36);
}

// Changed here since it was last saved to or synced from the cloud (unknown for copies from before
// this was tracked: false).
export const unsavedToCloud = srv => !!srv.cloudHash && planHash(srv) !== srv.cloudHash;

// This server now matches the cloud save made at savedAt (null if the cloud didn't say).
export function markCloudCopy(srv, savedAt) {
  srv.cloudSynced = true;
  if (savedAt) srv.cloudSavedAt = savedAt;
  else delete srv.cloudSavedAt;
  srv.cloudHash = planHash(srv);
}

// For a copy that is a new server of its own (Make a Copy, a "(moved)" copy): no cloud link.
export function dropCloudLink(srv) {
  delete srv.cloudSynced;
  delete srv.cloudSavedAt;
  delete srv.cloudHash;
  delete srv.savedAt;
  return srv;
}
