// SPDX-License-Identifier: GPL-3.0-only
// The tab-numbering extension a running Chrome uses must come from the running plugin version.
//
// Chrome reads an unpacked extension from the directory it was loaded from, and the lazy proxy
// loads it only on a cold start of Chrome, from its own plugin directory. The proxy is a
// singleton that nobody replaces, so the browser kept the extension of the plugin version that
// first started the proxy (1.5.2 in the case that showed it) through every later update.
//
// The download keeper (bin/chrome-download-keeper.mjs) is the one resident process that a newer
// plugin version does replace (on the next Claude session start) and that keeps a CDP connection
// to the browser. It calls syncTabNumbers() when it connects and every SYNC_MS afterwards: the
// extension from any other path is uninstalled and the keeper's own copy is loaded, in place,
// without restarting Chrome or touching windows and tabs. The new copy keeps the numbers the
// tabs already show (adoptNumbers in extension/tab-numbers/title-guard.js).
import fs from 'node:fs';
import path from 'node:path';

export const EXTENSION_NAME = /^Tab Numbers/;
export const SYNC_MS = 10_000;
// With no tab-numbering extension in Chrome at all, wait this long after connecting before
// loading one: on a cold start the lazy proxy loads its copy right after Chrome comes up, and
// two copies at once would fight over the titles of tabs opened in between.
export const COLD_START_GRACE_MS = 15_000;

function canonical(p) {
  if (typeof p !== 'string' || !p) return null;
  let r = path.resolve(p);
  try { r = fs.realpathSync(r); } catch {}
  return r.replace(/\/+$/, '');
}

/**
 * What to do, from Extensions.getExtensions. Returns {uninstall: [ids], load: bool, reason}.
 * - no extension from ownPath, others enabled -> uninstall the others, then load ours;
 * - ours loaded and others enabled too -> uninstall the others;
 * - only ours -> nothing;
 * - none enabled: one disabled by the user -> nothing (their choice); none at all -> load ours,
 *   but only `allowColdLoad` (after COLD_START_GRACE_MS), so the proxy's cold-start load wins.
 */
export function planTabNumbers(extensions, ownPath, { allowColdLoad = false } = {}) {
  const own = canonical(ownPath);
  const all = (extensions ?? []).filter((e) => EXTENSION_NAME.test(e?.name ?? ''));
  const enabled = all.filter((e) => e.enabled !== false);
  const ours = enabled.find((e) => canonical(e.path) === own);
  const others = enabled.filter((e) => e !== ours).map((e) => e.id);
  if (ours) return { uninstall: others, load: false, reason: others.length ? 'extra copies' : 'up to date' };
  if (others.length) return { uninstall: others, load: true, reason: 'other version loaded' };
  if (all.length) return { uninstall: [], load: false, reason: 'disabled in Chrome' };
  return { uninstall: [], load: allowColdLoad, reason: allowColdLoad ? 'not loaded' : 'not loaded yet' };
}

/**
 * Brings Chrome to planTabNumbers' answer over CDP. `send(method, params)` resolves with the
 * result or rejects. Old copies go first and ours is loaded after, so two copies never run at
 * once. If loading ours fails, the old copies are loaded back from their paths. Returns
 * {changed, reason, loaded?: id, removed: [paths]}; throws when Chrome refused a step.
 */
export async function syncTabNumbers(send, ownPath, { allowColdLoad = false } = {}) {
  if (!fs.existsSync(path.join(ownPath, 'manifest.json'))) return { changed: false, reason: 'no extension in the plugin', removed: [] };
  const { extensions = [] } = await send('Extensions.getExtensions', {});
  const plan = planTabNumbers(extensions, ownPath, { allowColdLoad });
  if (!plan.load && !plan.uninstall.length) return { changed: false, reason: plan.reason, removed: [] };
  const byId = new Map(extensions.map((e) => [e.id, e]));
  const removed = [];
  for (const id of plan.uninstall) {
    await send('Extensions.uninstall', { id });
    removed.push(byId.get(id)?.path ?? id);
  }
  if (!plan.load) return { changed: true, reason: plan.reason, removed };
  try {
    const { id } = await send('Extensions.loadUnpacked', { path: ownPath, enableInIncognito: true });
    return { changed: true, reason: plan.reason, loaded: id, removed };
  } catch (err) {
    for (const p of removed) {
      if (fs.existsSync(path.join(p, 'manifest.json'))) {
        await send('Extensions.loadUnpacked', { path: p, enableInIncognito: true }).catch(() => {});
      }
    }
    throw new Error(`loading ${ownPath} failed (${err.message}); old copies loaded back`);
  }
}
