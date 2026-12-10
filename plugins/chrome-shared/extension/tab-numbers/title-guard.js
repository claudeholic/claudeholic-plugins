// Tab Numbers — pure logic of the background title check (no chrome.* calls),
// shared by background.js and the plugin's tests (tests/tab-numbers.test.mjs).

// The background restores "[N] " at most RESTORE_LIMIT times per tab within
// RESTORE_WINDOW_MS. One more needed restore trips the guard: the background
// leaves that tab alone until it loads a new page (navigation or reload).
export const RESTORE_LIMIT = 5;
export const RESTORE_WINDOW_MS = 10_000;

// How long after a title change (or the end of a load) the background looks
// at the tab. The content script, which runs at document_idle and asks the
// background for the number first, gets this much time to do its job, so on
// ordinary pages the background has nothing to do. At most one check per tab
// per CHECK_DELAY_MS (throttle, not debounce: a page that changes its title
// all the time must still be looked at).
export const CHECK_DELAY_MS = 800;

const ANY_PREFIX_RE = /^\[\d+\](?:\s+|$)/;

/** The title without one leading "[N] " (any number), as the content script strips it. */
export function stripPrefix(title) {
  return String(title ?? '').replace(ANY_PREFIX_RE, '');
}

/**
 * True when `title` starts with this tab's own "[n]" followed by whitespace or
 * the end. Chrome strips trailing whitespace from titles, so a page with no
 * title of its own shows "[n]" alone, and that counts as numbered.
 */
export function hasOwnPrefix(title, n) {
  if (!Number.isInteger(n)) return true; // no number yet: nothing to restore
  const t = String(title ?? '');
  const p = `[${n}]`;
  return t.startsWith(p) && (t.length === p.length || /\s/.test(t[p.length]));
}

/** The title the background sets: "[n] " + the title the tab shows now, minus any old prefix. */
export function restoredTitle(title, n) {
  return `[${n}] ${stripPrefix(title)}`;
}

/**
 * Pages the background may write to: http, https and file. Not chrome://,
 * chrome-extension://, about:, data:, view-source:, and not the extension
 * store, which Chrome does not let extensions script.
 */
export function isRestorableUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol === 'file:') return true;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.hostname === 'chromewebstore.google.com') return false;
  if (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return false;
  return true;
}

/**
 * One step of the per-tab guard. `entry` is the tab's state ({times, tripped})
 * or undefined. Returns {allowed, entry}: when allowed, the caller restores
 * the title and stores the new entry (with `now` added); when not, it stores
 * the entry too (it may have just tripped). Times older than windowMs drop out.
 */
export function guardStep(entry, now, limit = RESTORE_LIMIT, windowMs = RESTORE_WINDOW_MS) {
  const e = entry ?? { times: [], tripped: false };
  if (e.tripped) return { allowed: false, entry: e };
  const times = e.times.filter((t) => now - t < windowMs);
  if (times.length >= limit) return { allowed: false, entry: { times, tripped: true } };
  return { allowed: true, entry: { times: [...times, now], tripped: false } };
}

/** The number in a "[N] ..." title, or null. */
export function prefixNumber(title) {
  const m = /^\[(\d+)\](?:\s|$)/.exec(String(title ?? ''));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Numbers for tabs the background finds open without a number, e.g. right
 * after a plugin update swapped this extension for a newer copy. A tab keeps
 * the number it already shows (`claim`: from its title, or from its page's
 * document.title where a viewer hides it, as in PDF tabs) unless another tab
 * already has that number; the rest get new numbers in the given order.
 * `tabs`: [{id, claim}] in window/index order. `state` ({next, tabs:
 * {tabId: n}}) is changed in place and returned.
 */
export function adoptNumbers(state, tabs) {
  const taken = new Set(Object.values(state.tabs));
  const fresh = [];
  for (const { id, claim } of tabs) {
    if (id === undefined || id < 0 || state.tabs[id] !== undefined) continue;
    if (Number.isSafeInteger(claim) && claim > 0 && !taken.has(claim)) {
      state.tabs[id] = claim;
      taken.add(claim);
      if (claim >= state.next) state.next = claim + 1;
    } else {
      fresh.push(id);
    }
  }
  for (const id of fresh) {
    state.tabs[id] = state.next;
    state.next += 1;
  }
  return state;
}
