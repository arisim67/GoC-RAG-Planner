// js/cloud.js
// Save to Cloud / Sync from Cloud, and opening shared plan links (?plan=...).
// On Cloudflare Pages, functions/index.js gives each shared plan link its own preview.

import { CLOUD_SYNC_URL } from './config.js';
import { state, activeSrv, save, planHash, unsavedToCloud, markCloudCopy } from './state.js';
import { renderAll, renderTabs } from './render.js';
import { renderPlanPreview, previewText } from './preview.js';
import { setBtnLabel } from './icons.js';
import { isOldSite, newSiteUrl } from './move.js';
import { takeVersion } from './versions.js';
import { showNotice } from './stickers.js';
import { esc, showToast } from './ui.js';

const WORKER_URL = CLOUD_SYNC_URL; // set in js/config.js

export async function publishToCloud() {
  const srv = activeSrv();
  if (!srv) return;

  // Save to Cloud is in the Setup toolbar and in the sidebar; both show the progress. Look the buttons
  // up each time, since renderAll() replaces them.
  const btns = () => [...document.querySelectorAll('[data-action="save-cloud"]')];
  const setBtns = (text, disabled) =>
    btns().forEach(b => {
      setBtnLabel(b, text);
      b.disabled = disabled;
    });
  const originalText = setBtnLabel(btns()[0], 'Saving...');
  setBtns('Saving...', true);

  try {
    // Link-preview image for Discord etc. If it can't be drawn, the plan still saves.
    const preview = await renderPlanPreview(srv);
    const { title, description } = previewText(srv);
    const { cloudSavedAt, cloudHash, savedAt: _s, ...plan } = srv;
    // baseSavedAt: the cloud save this copy is based on. The cloud refuses (409) if a newer one has been
    // saved since, from another device or tab, unless force says to replace it anyway.
    const body = { ...plan, baseSavedAt: cloudSavedAt || 0 };
    if (preview) Object.assign(body, { preview, previewMeta: { title, description } });
    const send = force =>
      fetch(WORKER_URL, {
        method: 'POST',
        body: JSON.stringify(force ? { ...body, force: true } : body),
        headers: { 'Content-Type': 'application/json' },
      });

    let response = await send(false);
    if (response.status === 409) {
      const newer = await response.json().catch(() => ({}));
      const replace = await showNotice({
        sticker: 'stop',
        title: 'The cloud has a newer copy',
        body: `<b>${esc(srv.name || 'This server')}</b> was saved to the cloud ${esc(when(newer.savedAt))} from another
          device or tab, after this device last saved or synced it. Saving now replaces that copy with this one.<br><br>
          To look at it first, cancel and use <b>Sync from Cloud</b>: your copy here is kept in <b>History</b>.`,
        ok: 'Replace it',
        cancel: 'Cancel',
        danger: true,
      });
      if (!replace) {
        setBtns(originalText, false);
        return;
      }
      setBtns('Saving...', true);
      response = await send(true);
    }

    if (response.ok) {
      // The cloud answers with the time it stored this save (an older cloud-worker just says "Saved")
      const reply = await response.json().catch(() => ({}));
      markCloudCopy(srv, reply.savedAt); // also shows "Cloud Linked" in the header
      save();

      // Put the plan's link in the address bar right away, so a refresh reopens the shared copy
      window.history.replaceState({}, document.title, window.location.pathname + '?plan=' + srv.id);

      // Built from wherever the app is opened; from the old address, links point to the new site.
      // &v= changes on each save so Discord fetches the new preview instead of reusing a cached one;
      // the app ignores it.
      const base = isOldSite() ? newSiteUrl() : window.location.origin + window.location.pathname;
      const shareUrl = base + '?plan=' + srv.id + '&v=' + Date.now().toString(36);
      // Safari drops the "user gesture" after an awaited fetch, so the clipboard write can be
      // refused even though the save worked. Treat that as a copy failure, not a save failure.
      let copied = false;
      try {
        await navigator.clipboard.writeText(shareUrl);
        copied = true;
      } catch (e) {
        console.warn('Clipboard blocked', e);
      }
      setBtns(copied ? '✓ Saved & Copied!' : '✓ Saved!', true);
      setTimeout(() => setBtns(originalText, false), 2500);
      if (!copied) setTimeout(() => window.prompt('Saved! Copy this share link:', shareUrl), 50);
    } else {
      throw new Error('Failed to save to cloud');
    }
  } catch (err) {
    console.error(err);
    showNotice({
      sticker: 'crying',
      title: "Couldn't save to the cloud",
      body: 'Check your connection and try again. Your plan is still saved in this browser.',
    });
    setBtns(originalText, false);
  }
}

export async function syncFromCloud() {
  const srv = activeSrv();
  if (!srv) return;

  // renderAll() rebuilds the page, replacing this button, so always look up the current one.
  const syncBtn = () => document.getElementById('btn-sync-cloud');
  const setBtn = (text, disabled) => {
    const b = syncBtn();
    if (b) {
      setBtnLabel(b, text);
      b.disabled = disabled;
    }
  };
  const originalText = setBtnLabel(syncBtn(), 'Syncing...');
  setBtn('Syncing...', true);

  try {
    const res = await fetch(`${WORKER_URL}?plan=${srv.id}&t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('Plan not found in cloud');

    const sharedSrv = await res.json();
    const existingIdx = state.servers.findIndex(s => s.id === sharedSrv.id);
    let label = '✓ Synced!';
    if (existingIdx >= 0) {
      const mine = state.servers[existingIdx];
      const choice = await chooseCopy(mine, sharedSrv);
      if (choice === 'cloud') {
        takeVersion(mine, 'Before syncing from the cloud');
        state.servers[existingIdx] = fromCloud(sharedSrv, mine);
      } else if (choice === 'mine-newer') {
        label = 'Up to date';
        showToast(
          "This device has changes that aren't in the cloud yet, so it was kept. Save to Cloud to share them.",
          false,
          5000,
        );
      } else {
        label = choice === 'mine' ? 'Kept yours' : 'Up to date';
      }
    }

    window.history.replaceState({}, document.title, window.location.pathname + '?plan=' + srv.id);
    save();
    renderAll();

    setBtn(label, true);
  } catch (err) {
    console.error(err);
    showNotice({
      sticker: 'crying',
      title: "Couldn't sync from the cloud",
      body: 'No cloud copy of this server was found, or the cloud could not be reached. Your plan here is unchanged.',
    });
    setBtn('Error', true);
  }

  setTimeout(() => setBtn(originalText, false), 2500);
}

// The cloud copy, ready to put in place of `old` (null for someone opening the link the first time).
// It stays view-only for a viewer and editable for whoever had it editable. A viewer keeps their own
// choice of guild in Daily Messages, which isn't part of the plan.
function fromCloud(fresh, old) {
  fresh.isViewOnly = old ? !!old.isViewOnly : true;
  if (fresh.isViewOnly && old?.msgGuild && fresh.guilds?.some(g => g.id === old.msgGuild)) {
    fresh.msgGuild = old.msgGuild;
  }
  markCloudCopy(fresh, fresh.savedAt);
  delete fresh.savedAt; // kept as cloudSavedAt
  return fresh;
}

// When the link is opened or synced and this device already has the server: which copy to keep.
//   'cloud'       take the cloud copy (nothing here would be lost, or the person chose it)
//   'mine-newer'  keep this one: it has changes not saved to the cloud, and the cloud has nothing newer
//   'mine'        keep this one: both changed, and the person chose this device's copy
//   'keep'        keep this one: it already matches the newest cloud save
// A view-only copy always takes the cloud's: it can't have changes of its own.
async function chooseCopy(mine, cloud, beforeAsking = () => {}) {
  if (mine.isViewOnly) return 'cloud';
  if (planHash(mine) === planHash(cloud)) return 'cloud'; // the same plan
  const cloudAt = cloud.savedAt || 0;
  // Copies from before saves were stamped can't tell which is newer: ask, rather than guess.
  const tracked = !!mine.cloudHash;
  // The cloud answered with an older save than this device already has (it can lag a minute): keep it.
  if (tracked && cloudAt && cloudAt < (mine.cloudSavedAt || 0)) return 'keep';
  if (tracked && !unsavedToCloud(mine)) return 'cloud'; // unchanged here since the last cloud save
  if (tracked && cloudAt && cloudAt <= (mine.cloudSavedAt || 0)) return 'mine-newer';
  beforeAsking();
  const useCloud = await showNotice({
    sticker: 'confused',
    title: 'Two different copies',
    body: tracked
      ? `<b>${esc(mine.name || 'This server')}</b> was saved to the cloud ${esc(when(cloudAt))} from another device or
        tab, and this device also has changes that aren't in the cloud. Which copy do you want here?`
      : `The cloud copy of <b>${esc(mine.name || 'this server')}</b> is different from the one on this device.
        Which copy do you want here?`,
    ok: 'Use the cloud copy',
    cancel: "Keep this device's",
  });
  if (useCloud) {
    showToast("This device's copy is kept in History if you need it back.", false, 4000);
    return 'cloud';
  }
  return 'mine';
}

// "today at 9:41 PM", "yesterday at…", "on Dec 9 at…"
function when(at) {
  if (!at) return 'recently';
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = new Date(d).setHours(0, 0, 0, 0);
  const today = new Date().setHours(0, 0, 0, 0);
  if (day === today) return `today at ${time}`;
  if (today - day === 86400000) return `yesterday at ${time}`;
  return `on ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${time}`;
}

export async function checkUrlForSharedPlan() {
  const params = new URLSearchParams(window.location.search);
  const planId = params.get('plan');
  if (!planId) return;

  try {
    const res = await fetch(`${WORKER_URL}?plan=${planId}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('Plan not found');
    const sharedSrv = await res.json();
    const existingIdx = state.servers.findIndex(s => s.id === sharedSrv.id);
    if (existingIdx >= 0) {
      const mine = state.servers[existingIdx];
      // The page isn't drawn yet: show this server behind the question, if there is one.
      state.activeId = sharedSrv.id;
      const choice = await chooseCopy(mine, sharedSrv, () => {
        renderTabs();
        renderAll();
      });
      if (choice === 'cloud') {
        takeVersion(mine, 'Before opening the shared link');
        state.servers[existingIdx] = fromCloud(sharedSrv, mine);
      } else if (choice === 'mine-newer') {
        showToast("Kept this device's copy: it has changes that aren't in the cloud yet.", false, 5000);
      }
    } else {
      // It's a new visitor: Lock the UI
      state.servers.push(fromCloud(sharedSrv, null));
    }
    state.activeId = sharedSrv.id;
    save();
  } catch (err) {
    console.error(err);
    showNotice({
      sticker: 'confused',
      title: "This link didn't open",
      body: 'The shared plan may have expired, or the link is incomplete. Ask whoever sent it for a new one.',
    });
  }
}
