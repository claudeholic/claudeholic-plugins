// Tab Numbers — przydziela kartom stabilne, sekwencyjne numery.
// Stan w chrome.storage.session: { next: <kolejny numer>, tabs: {tabId: numer} }.
// Numer żyje tak długo jak karta (nawigacja/przeładowanie go nie zmienia),
// a po zamknięciu karty NIE jest reużywany (licznik tylko rośnie).
// Tło pilnuje też tytułu tam, gdzie content script nie wystarcza (PDF itp.),
// patrz sekcja na końcu pliku i title-guard.js.

import {
  CHECK_DELAY_MS, adoptNumbers, guardStep, hasOwnPrefix, isRestorableUrl, prefixNumber, restoredTitle,
} from './title-guard.js';

let queue = Promise.resolve();

// Wszystkie mutacje stanu przez jedną kolejkę — dwa równoczesne zapytania
// nie mogą dostać tego samego numeru.
function withState(fn) {
  const run = queue.then(async () => {
    const {next = 1, tabs = {}} = await chrome.storage.session.get(['next', 'tabs']);
    const state = {next, tabs};
    const result = await fn(state);
    await chrome.storage.session.set({next: state.next, tabs: state.tabs});
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

function assignNumber(tabId) {
  return withState(state => {
    if (state.tabs[tabId] === undefined) {
      state.tabs[tabId] = state.next;
      state.next += 1;
    }
    return state.tabs[tabId];
  });
}

chrome.tabs.onCreated.addListener(tab => {
  if (tab.id !== undefined && tab.id >= 0) assignNumber(tab.id);
});

chrome.tabs.onRemoved.addListener(tabId => {
  withState(state => { delete state.tabs[tabId]; });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'get-tab-number' && sender.tab && sender.tab.id >= 0) {
    assignNumber(sender.tab.id).then(n => sendResponse({number: n}));
    return true; // odpowiedź asynchroniczna
  }
});

// Karty otwarte zanim wystartował service worker (np. po instalacji
// rozszerzenia albo restarcie przeglądarki) — ponumeruj po kolei okien/kart.
// Karta, która już pokazuje "[N]" (nadany przez wcześniejszą kopię tego
// rozszerzenia, np. przed podmianą na nową wersję pluginu), zatrzymuje N.
// Pierwsze zadanie w kolejce stanu: zapytania content scriptów czekają na nie.
async function claimOf(tab) {
  const n = prefixNumber(tab.title);
  if (n !== null || !isRestorableUrl(tab.url)) return n;
  // Tytuł karty bez numeru (np. karta PDF): numer może być w document.title strony.
  try {
    const probe = chrome.scripting.executeScript({target: {tabId: tab.id}, func: () => document.title});
    const timeout = new Promise(resolve => setTimeout(() => resolve([]), 1000));
    const [r] = await Promise.race([probe, timeout]);
    return prefixNumber(r?.result);
  } catch {
    return null;
  }
}

withState(async state => {
  const tabs = (await chrome.tabs.query({}))
    .filter(t => t.id !== undefined && t.id >= 0 && state.tabs[t.id] === undefined)
    .sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index));
  const claims = await Promise.all(tabs.map(async t => ({id: t.id, claim: await claimOf(t)})));
  adoptNumbers(state, claims);
  // Karty, których tytuł nie zmieni się sam (np. PDF otwarty przed podmianą
  // rozszerzenia), też przechodzą przez sprawdzenie tytułu w tle.
  for (const t of tabs) scheduleCheck(t.id);
});

// ---- Background check of the title (the content script stays the main way) ----
//
// Some pages set the tab title after the content script, from outside the
// page's own <title>: Chrome's PDF viewer shows the PDF's Title or file name
// and wins over the "[N] " the content script wrote. The same may happen in
// cases nobody foresaw (other viewers, pages that replace <head>). So the
// background watches title changes, and when a tab's title does not start
// with the tab's own "[N]" a moment later, it sets "[N] <shown title>" in the
// page itself (chrome.scripting). A later write of document.title wins again.
// The guard (title-guard.js) stops that for a tab after RESTORE_LIMIT restores
// within RESTORE_WINDOW_MS, until the tab loads a new page.

const pendingChecks = new Map(); // tabId -> timeout id (throttle)
let guards = null;               // tabId -> {times, tripped}; mirrored in storage.session

async function loadGuards() {
  if (guards) return guards;
  const {guards: saved = {}} = await chrome.storage.session.get('guards');
  guards ??= saved;
  return guards;
}

function saveGuards() {
  return chrome.storage.session.set({guards}).catch(() => {});
}

async function resetGuard(tabId) {
  await loadGuards();
  if (guards[tabId] === undefined) return;
  delete guards[tabId];
  await saveGuards();
}

function scheduleCheck(tabId) {
  if (pendingChecks.has(tabId)) return;
  pendingChecks.set(tabId, setTimeout(() => {
    pendingChecks.delete(tabId);
    checkTitle(tabId).catch(() => {});
  }, CHECK_DELAY_MS));
}

// Runs in the page (isolated world). Writing the value document.title already
// holds does not update the tab title, so clear it first in that case. A
// document with neither <head> nor <title> ignores document.title, so give it
// a <title> (this only happens on pages the content script could not number).
function setPageTitle(want) {
  const html = document.documentElement;
  if (html && html.namespaceURI === 'http://www.w3.org/1999/xhtml' && !document.querySelector('title')) {
    const t = document.createElement('title');
    (document.head || html).prepend(t);
  }
  if (document.title === want) document.title = '';
  document.title = want;
}

async function checkTitle(tabId) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return; } // closed meanwhile
  if (tab.status !== 'complete' || !isRestorableUrl(tab.url)) return;
  const n = await assignNumber(tabId);
  if (hasOwnPrefix(tab.title, n)) return;
  await loadGuards();
  const step = guardStep(guards[tabId], Date.now());
  guards[tabId] = step.entry;
  await saveGuards();
  if (!step.allowed) return;
  await chrome.scripting.executeScript({
    target: {tabId},
    func: setPageTitle,
    args: [restoredTitle(tab.title, n)],
  }).catch(() => {}); // error page, page gone, not scriptable: counted, nothing else
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId < 0) return;
  // A new page (another address or a reload): the guard starts from zero.
  if (changeInfo.status === 'loading') resetGuard(tabId);
  if (changeInfo.title !== undefined || changeInfo.status === 'complete') scheduleCheck(tabId);
});

chrome.tabs.onRemoved.addListener(tabId => {
  clearTimeout(pendingChecks.get(tabId));
  pendingChecks.delete(tabId);
  resetGuard(tabId);
});
