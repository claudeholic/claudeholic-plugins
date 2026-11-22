// SPDX-License-Identifier: GPL-3.0-only
/**
 * crek-posting-walker — turns a DOM subtree into CREK posting text (the format is defined in
 * crek-posting-format.mjs), and the page-side code of crek-posting-text.mjs that picks the posting's
 * container on the page.
 *
 * Both functions below run in the browser: crek-posting-text.mjs stringifies them
 * (Function.prototype.toString) into one Runtime.evaluate expression — pageExpression() — so they
 * are self-contained, use only standard DOM APIs (nodeType, localName, childNodes, getAttribute,
 * matches, querySelectorAll, closest, contains, getComputedStyle, DOMParser) and never modify the
 * page: no clicks, no focus, no scrolling, no node added, removed or cloned. The tests run them in
 * Node on a small fake DOM.
 *
 * walkPosting(root, {style, exclude, skip, stats}) — what the reader sees, as CREK posting text:
 *   - only visible elements: display:none, visibility:hidden, aria-hidden="true", the hidden
 *     attribute and visually-hidden screen-reader text are left out, so is a closed <details>;
 *   - the separator rule (so that words of adjacent elements never glue, as innerText does on
 *     pracuj.pl): a space after every text node and after every inline element, a line break
 *     before and after every block element (by the computed display; without a style accessor,
 *     as in a JSON-LD description, by the tag's default display); the space a separator adds is
 *     dropped before , . ; : ! ? ) and after ( [;
 *   - p, headings, blockquote and hr: an empty line around; br: a line break;
 *   - b/strong or font-weight >= 600: **…**; i/em or font-style italic: *…*; marks never around
 *     whitespace or punctuation only, never across a line break, never nested twice, spaces
 *     outside the marks ("**Requirements:** text");
 *   - ul > li "- ", ol > li "1. " (with start / value), nested lists indented by 2 spaces per level;
 *   - h1–h6 and role=heading: "## Heading" on a line of its own (no bold inside);
 *   - table rows (display table-row): one line, cells joined " | ";
 *   - a: its text only; img, svg, video, iframe, button, input, select, textarea, nav, aside,
 *     footer, script, style, noscript, template and a form (unless it wraps the page — it holds the
 *     h1) are skipped, so are role=button / navigation / dialog and the like, and every element
 *     matching a selector of `exclude` or the `skip` predicate;
 *   - pre (and white-space: pre / pre-wrap): verbatim; pre-line: line breaks kept;
 *   - other whitespace collapsed as in white-space: normal.
 * Returns the text (lines trimmed at the end, at most one empty line in a row); with `stats`
 * {text, chars, linkChars}. The caller passes it through normalizePostingText.
 *
 * pagePosting(opts, walk, env) — the posting on the open page, read only. The container, in order:
 *   1. opts.strategy "linkedin": by headings, not classes (LinkedIn's classes are hashed): the top
 *      card (the block holding the h1: title, company, location, work mode, rate when shown) and
 *      the card holding "About the job" / "Informacje o ofercie pracy", which also holds
 *      "Requirements added by the job poster" / "Wymagania dodane przez publikującego ofertę pracy"
 *      (appended when it is elsewhere); sibling cards (people, the company, similar jobs, Premium)
 *      are left out. A visible "See more" / "… więcej" in the description marks it `collapsed`;
 *   2. opts.selector: the first CSS selector that matches with some text wins; all its matches,
 *      in document order, minus opts.exclude;
 *   3. JSON-LD JobPosting.description (unless opts.jsonld === false), parsed by DOMParser (inert:
 *      nothing runs, nothing loads), converted by tag names;
 *   4. a heuristic: around the h1 and section headings (Requirements, Wymagania, Obowiązki, …), the
 *      ancestor with the most non-link text, outside nav / footer / aside / dialogs.
 * No "whole body" step. Returns {url, title, status, h1, urls, page_text, method, selector, text,
 * jsonld: {title, text} | null, collapsed, warnings}.
 */

export function walkPosting(root, opts) {
  const o = opts || {};
  const style = typeof o.style === 'function' ? o.style : null;
  const exclude = Array.isArray(o.exclude) ? o.exclude.filter((s) => typeof s === 'string' && s) : [];
  const skipFn = typeof o.skip === 'function' ? o.skip : null;

  const DISPLAY = {
    address: 'block', article: 'block', aside: 'block', blockquote: 'block', body: 'block', center: 'block',
    dd: 'block', details: 'block', dialog: 'block', dir: 'block', div: 'block', dl: 'block', dt: 'block',
    fieldset: 'block', figcaption: 'block', figure: 'block', footer: 'block', form: 'block', h1: 'block',
    h2: 'block', h3: 'block', h4: 'block', h5: 'block', h6: 'block', header: 'block', hgroup: 'block',
    hr: 'block', html: 'block', legend: 'block', li: 'list-item', main: 'block', menu: 'block', nav: 'block',
    ol: 'block', p: 'block', pre: 'block', search: 'block', section: 'block', summary: 'block', ul: 'block',
    table: 'table', caption: 'table-caption', thead: 'table-header-group', tbody: 'table-row-group',
    tfoot: 'table-footer-group', tr: 'table-row', td: 'table-cell', th: 'table-cell', col: 'table-column',
    colgroup: 'table-column-group', head: 'none', script: 'none', style: 'none', template: 'none',
    title: 'none', meta: 'none', link: 'none', base: 'none', area: 'none', datalist: 'none', param: 'none',
  };
  const SKIP_TAGS = {
    img: 1, picture: 1, svg: 1, video: 1, audio: 1, canvas: 1, iframe: 1, object: 1, embed: 1, map: 1,
    button: 1, input: 1, select: 1, textarea: 1, option: 1, nav: 1, aside: 1, footer: 1, script: 1,
    style: 1, noscript: 1, template: 1, head: 1, title: 1, meta: 1, link: 1, math: 1,
  };
  const SKIP_ROLES = {
    button: 1, navigation: 1, complementary: 1, contentinfo: 1, search: 1, dialog: 1, alertdialog: 1,
    tooltip: 1, menu: 1, menubar: 1, toolbar: 1,
  };

  // ------------------------------------------------------------ output state
  let buf = '';            // everything written so far
  let lineHas = false;     // the current line has content
  let nl = 0;              // line breaks wanted before the next content
  let sp = 0;              // space wanted before the next content: 0 none, 1 separator, 2 real
  let open = [];           // formatting marks open on the current line, outermost first
  let chars = 0;
  let linkChars = 0;
  let itemPrefix = null;   // "  - " of a list item whose first line is not written yet
  let contIndent = '';     // indentation of the further lines of the current list item
  let atItemStart = false; // nothing of the current list item written yet
  let inItem = 0;
  let inHeading = 0;
  let headingPending = false;
  let inCell = 0;
  let cellSep = false;     // " | " wanted before the next content (a cell after a filled one)
  let rowHas = false;
  let inLink = 0;
  const lists = [];        // {ordered, n}

  const attr = (el, n) => (el.getAttribute ? el.getAttribute(n) : null);
  const tagOf = (el) => String(el.localName || el.tagName || '').toLowerCase();

  function closeMarks() {
    if (open.length) { buf += open.slice().reverse().join(''); open = []; }
  }
  function brk(n) {
    if (inCell || inHeading) { if (sp < 1) sp = 1; return; }
    if (atItemStart) return;
    closeMarks();
    const m = inItem ? 1 : n;
    if (nl < m) nl = m;
  }
  function br() {
    if (inCell || inHeading) { if (sp < 2) sp = 2; return; }
    if (atItemStart) return;
    closeMarks();
    if (!buf) return;
    nl = Math.min(2, nl + 1);
  }
  function startLine() {
    if (nl && buf) {
      closeMarks();
      buf += '\n'.repeat(Math.min(2, nl));
      lineHas = false;
    }
    nl = 0;
    if (!lineHas) {
      let prefix = itemPrefix !== null ? itemPrefix : (inItem ? contIndent : '');
      if (inHeading && headingPending) prefix += '## ';
      buf += prefix;
      itemPrefix = null;
      atItemStart = false;
      headingPending = false;
      sp = 0;
    }
  }
  function lastChar() { return buf ? buf[buf.length - 1] : ''; }
  function sameMarks(a, b) { return a.length === b.length && a.every((x, i) => x === b[i]); }
  function emit(words, st) {
    startLine();
    if (cellSep) { closeMarks(); buf += ' | '; cellSep = false; sp = 0; }
    const wanted = [];
    if (st.bold && !inHeading && !st.pre) wanted.push('**');
    if (st.italic && !st.pre) wanted.push('*');
    // the marks already open stay outermost, in their order; new ones go inside
    const want = open.filter((m) => wanted.includes(m)).concat(wanted.filter((m) => !open.includes(m)));
    const wordy = /[\p{L}\p{N}]/u.test(words);
    let add = [];
    if (!sameMarks(open, want)) {
      // keep the marks both share (outermost first), close the rest, open the new ones after the space
      let k = 0;
      while (k < open.length && k < want.length && open[k] === want[k]) k++;
      if (wordy) {
        if (open.length > k) { buf += open.slice(k).reverse().join(''); open = open.slice(0, k); }
        add = want.slice(k);
      } else if (!open.every((m) => want.includes(m))) closeMarks();
    }
    if (sp && lineHas) {
      const soft = sp === 1;
      const noBefore = soft && /^[,.;:!?)\]}%…]/.test(words);
      const noAfter = soft && /[(\[{„]$/.test(lastChar());
      if (!noBefore && !noAfter) buf += ' ';
    }
    if (add.length) { buf += add.join(''); open = open.concat(add); }
    buf += words;
    lineHas = true;
    rowHas = rowHas || inCell > 0;
    sp = 0;
    chars += words.length;
    if (inLink) linkChars += words.length;
  }
  function verbatim(text) {
    const segs = text.split('\n');
    for (let i = 0; i < segs.length; i++) {
      if (i > 0) {
        if (inCell || inHeading) { if (sp < 2) sp = 2; continue; }
        if (!lineHas) startLine();
        closeMarks();
        buf += '\n';
        lineHas = false;
      }
      const s = segs[i].replace(/\t/g, '  ');
      if (!s) continue;
      if (!s.trim()) { if (lineHas) buf += s; continue; }
      startLine();
      if (cellSep) { buf += ' | '; cellSep = false; }
      if (sp && lineHas) buf += ' ';
      sp = 0;
      buf += s;
      lineHas = true;
      chars += s.length;
      if (inLink) linkChars += s.length;
    }
  }
  function textNode(node, st) {
    const raw = String(node.nodeValue ?? node.data ?? node.textContent ?? '');
    if (!raw) return;
    if (st.pre) { verbatim(raw.replace(/\r\n?/g, '\n')); return; }
    if (st.preLine) {
      const segs = raw.replace(/\r\n?/g, '\n').split('\n');
      segs.forEach((seg, i) => { if (i > 0) br(); inlineText(seg, st); });
      if (sp < 1) sp = 1;
      return;
    }
    inlineText(raw, st);
    if (sp < 1) sp = 1; // the separator rule: a space after every text node
  }
  function inlineText(raw, st) {
    const c = raw.replace(/[ \t\n\r\f ]+/g, ' ');
    if (!c) return;
    if (c[0] === ' ' && sp < 2) sp = 2;
    const w = c.trim();
    if (w) emit(w, st);
    if (w && c.length > 1 && c[c.length - 1] === ' ') sp = 2;
  }
  function weightOf(v) {
    if (v === undefined || v === null || v === '') return null;
    if (v === 'bold' || v === 'bolder') return 700;
    if (v === 'normal' || v === 'lighter') return 400;
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  }
  function visuallyHidden(cs) {
    if (cs.position !== 'absolute' && cs.position !== 'fixed') return false;
    if (cs.clip && /rect\(\s*0(px)?[\s,]+0(px)?[\s,]+0(px)?[\s,]+0(px)?\s*\)/.test(cs.clip)) return true;
    if (cs.clipPath && /inset\(\s*50%/.test(cs.clipPath)) return true;
    const w = parseFloat(cs.width);
    const h = parseFloat(cs.height);
    return w <= 1 && h <= 1 && cs.overflow === 'hidden';
  }
  function computed(el) {
    if (!style) return null;
    try { return style(el) || null; } catch { return null; }
  }
  function children(el, inh) {
    const kids = el.childNodes || [];
    for (let i = 0; i < kids.length; i++) visit(kids[i], inh, false);
  }

  function visit(node, inh, isRoot) {
    if (!node) return;
    if (node.nodeType === 3) { textNode(node, inh); return; }
    if (node.nodeType === 9 || node.nodeType === 11) {
      const start = node.nodeType === 9 ? (node.body || node.documentElement) : node;
      if (start === node) children(node, inh); else visit(start, inh, true);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = tagOf(el);
    const role = String(attr(el, 'role') || '').toLowerCase();
    if (!isRoot) {
      if (SKIP_TAGS[tag]) return;
      if (tag === 'form' && !(el.querySelector && el.querySelector('h1'))) return;
      if (SKIP_ROLES[role]) return;
      if (skipFn && skipFn(el)) return;
      for (const sel of exclude) {
        try { if (el.matches && el.matches(sel)) return; } catch { /* a bad selector excludes nothing */ }
      }
    }
    if (el.hidden === true || (el.hasAttribute && el.hasAttribute('hidden'))) return;
    if (String(attr(el, 'aria-hidden') || '').toLowerCase() === 'true') return;
    const cs = computed(el);
    if (!cs && /(^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)/i.test(String(attr(el, 'style') || ''))) return;
    const display = String((cs && cs.display) || DISPLAY[tag] || 'inline');
    if (display === 'none') return;
    if (cs && (cs.visibility === 'hidden' || cs.visibility === 'collapse')) return;
    if (cs && visuallyHidden(cs)) return;
    if (tag === 'br') { br(); return; }
    if (tag === 'wbr') return;
    if (tag === 'hr') { brk(2); return; }

    const w = weightOf(cs && cs.fontWeight);
    const bold = w !== null ? w >= 600 : (inh.bold || tag === 'b' || tag === 'strong');
    const fs = cs && cs.fontStyle;
    const italic = fs ? /italic|oblique/.test(fs) : (inh.italic || tag === 'i' || tag === 'em');
    const ws = String((cs && cs.whiteSpace) || (tag === 'pre' || tag === 'listing' || tag === 'xmp' ? 'pre' : inh.ws));
    const st = {
      bold, italic, ws,
      pre: /^(pre|pre-wrap|break-spaces)$/.test(ws),
      preLine: ws === 'pre-line',
    };
    const inPre = inh.pre;

    if (tag === 'details' && !(el.hasAttribute && el.hasAttribute('open'))) {
      // closed: only the summary shows
      brk(1);
      for (const k of el.childNodes || []) if (k.nodeType === 1 && tagOf(k) === 'summary') visit(k, st, false);
      brk(1);
      return;
    }
    if (display === 'contents') { children(el, st); return; }

    const heading = /^h[1-6]$/.test(tag) || role === 'heading';
    const isList = tag === 'ul' || tag === 'ol' || tag === 'menu' || role === 'list';
    // (Chrome shows <summary> as list-item: its triangle, not a list)
    const isItem = tag === 'li' || role === 'listitem' || (display === 'list-item' && tag !== 'summary');
    const isRow = display === 'table-row';
    const isCell = display === 'table-cell';
    const inline = display.indexOf('inline') === 0 || display === 'ruby';
    if (tag === 'a') inLink++;

    if (inPre && !isRoot) {
      children(el, st);
    } else if (isCell) {
      if (rowHas) cellSep = true;
      inCell++;
      children(el, st);
      inCell--;
      if (sp < 1) sp = 1;
    } else if (inline) {
      children(el, st);
      if (sp < 1) sp = 1; // the separator rule: a space after every inline element
    } else if (isRow) {
      brk(1);
      const saved = [rowHas, cellSep];
      rowHas = false;
      cellSep = false;
      children(el, st);
      [rowHas, cellSep] = saved;
      brk(1);
    } else if (isList) {
      brk(1);
      const start = parseInt(attr(el, 'start'), 10);
      lists.push({ ordered: tag === 'ol', n: Number.isFinite(start) ? start - 1 : 0 });
      children(el, st);
      lists.pop();
      brk(1);
    } else if (isItem) {
      brk(1);
      const list = lists.length ? lists[lists.length - 1] : { ordered: false, n: 0 };
      let marker = '- ';
      if (list.ordered) {
        const v = parseInt(attr(el, 'value'), 10);
        list.n = Number.isFinite(v) ? v : list.n + 1;
        marker = `${list.n}. `;
      }
      const indent = '  '.repeat(Math.max(0, lists.length - 1));
      const saved = [contIndent, inItem];
      itemPrefix = indent + marker;
      contIndent = indent + ' '.repeat(marker.length);
      atItemStart = true;
      inItem++;
      children(el, st);
      if (atItemStart) { itemPrefix = null; atItemStart = false; } // nothing in it: no bare marker
      [contIndent, inItem] = saved;
      brk(1);
    } else if (heading && !inItem && !inCell && !inHeading) {
      brk(2);
      inHeading++;
      headingPending = true;
      children(el, st);
      inHeading--;
      headingPending = false;
      closeMarks();
      brk(2);
    } else if (tag === 'p' || tag === 'blockquote' || heading) {
      brk(2);
      children(el, st);
      brk(2);
    } else {
      brk(1);
      children(el, st);
      brk(1);
    }
    if (tag === 'a') inLink--;
  }

  visit(root, { bold: false, italic: false, ws: 'normal', pre: false, preLine: false }, true);
  closeMarks();
  const text = buf.split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '');
  return o.stats ? { text, chars, linkChars } : text;
}

export function pagePosting(opts, walk, env) {
  const o = opts || {};
  const doc = env.document;
  const gcs = typeof env.getComputedStyle === 'function'
    ? (el) => { try { return env.getComputedStyle(el); } catch { return null; } } : null;
  const clean = (s) => String(s || '').replace(/[\s ]+/g, ' ').trim();
  const out = {
    url: env.location ? String(env.location.href) : null,
    title: clean(doc.title),
    status: null,
    h1: null,
    urls: [],
    page_text: '',
    method: null,
    selector: null,
    text: '',
    jsonld: null,
    collapsed: false,
    warnings: [],
  };
  try {
    const nav = env.performance && env.performance.getEntriesByType && env.performance.getEntriesByType('navigation')[0];
    out.status = nav && nav.responseStatus ? nav.responseStatus : null;
  } catch { /* no timing */ }
  const body = doc.body || doc.documentElement;
  if (body) out.page_text = String(body.innerText ?? body.textContent ?? '').slice(0, 200000);

  const exclude = Array.isArray(o.exclude) ? o.exclude : [];
  const W = (root, extra) => walk(root, { style: gcs, exclude, ...(extra || {}) });
  const all = (sel, root) => { try { return Array.from((root || doc).querySelectorAll(sel)); } catch { return []; } };
  const visible = (el) => {
    for (let x = el; x && x.nodeType === 1; x = x.parentElement) {
      if (x.hidden === true || (x.getAttribute && x.getAttribute('aria-hidden') === 'true')) return false;
      const cs = gcs ? gcs(x) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
    }
    return true;
  };

  // Other addresses of the same posting, for matching the copy to a row.
  for (const el of all('link[rel="canonical"], meta[property="og:url"]')) {
    const v = el.getAttribute('href') || el.getAttribute('content');
    if (v && /^https?:/i.test(v)) out.urls.push(v);
  }
  const h1 = all('h1').find(visible) || null;
  if (h1) out.h1 = clean(h1.textContent);

  // ---------------------------------------------------------- JSON-LD JobPosting
  if (o.jsonld !== false) {
    const found = [];
    const look = (x, depth) => {
      if (!x || typeof x !== 'object' || depth > 5) return;
      if (Array.isArray(x)) { x.forEach((y) => look(y, depth + 1)); return; }
      const t = x['@type'];
      if (t === 'JobPosting' || (Array.isArray(t) && t.includes('JobPosting'))) found.push(x);
      if (x['@graph']) look(x['@graph'], depth + 1);
    };
    for (const s of all('script[type="application/ld+json"]')) {
      try { look(JSON.parse(s.textContent), 0); } catch { /* not JSON */ }
    }
    const jp = found.find((x) => typeof x.description === 'string' && x.description.trim());
    if (jp) {
      let d = jp.description;
      let text = '';
      const parse = (html) => (env.DOMParser ? new env.DOMParser().parseFromString(html, 'text/html') : null);
      if (!/<[a-z!/]/i.test(d) && /&lt;\/?[a-z]/i.test(d)) {
        const once = parse(d); // HTML escaped twice: unescape once
        if (once && once.body) d = once.body.textContent;
      }
      if (/<[a-z!/]/i.test(d)) {
        const parsed = parse(d);
        if (parsed) text = walk(parsed.body || parsed, { style: null, exclude: [] });
      } else {
        text = d.replace(/\r\n?/g, '\n');
      }
      if (text.trim()) out.jsonld = { title: clean(jp.title || jp.name || ''), text };
    }
  }

  // ---------------------------------------------------------- 1. LinkedIn, by headings
  const block = (texts) => texts.filter((x) => x && x.trim()).join('\n\n');
  if (o.strategy === 'linkedin') {
    const ABOUT = /^(about the job|informacje o ofercie pracy)$/i;
    const REQ = /^(requirements added by the job poster|wymagania dodane przez publikującego ofertę pracy)$/i;
    const LEAVE = /^(people you can reach out to|osoby, z którymi możesz się skontaktować|meet the hiring team|poznaj zespół rekrutacyjny|about the company|informacje o firmie|more jobs|więcej ofert pracy|similar jobs|podobne oferty pracy|people also viewed|set alert for similar jobs|ustaw alert o podobnych ofertach pracy|.*\bpremium\b.*|see how you compare.*|zobacz, jak wypadasz.*|odblokowywanie szczegółowych informacji.*|job search faster.*|looking for talent\?.*)$/i;
    const MORE = /^(…|\.\.\.)?\s*(see more|show more|more|więcej|pokaż więcej|zobacz więcej)$/i;
    const heads = all('h1, h2, h3, h4, [role="heading"]').filter(visible);
    const about = heads.find((h) => ABOUT.test(clean(h.textContent)));
    if (about) {
      const req = heads.find((h) => REQ.test(clean(h.textContent))) || null;
      const keep = [about, req, h1].filter(Boolean);
      const lca = (a, b) => { for (let x = a; x; x = x.parentElement) if (x.contains(b)) return x; return null; };
      const childOn = (r, el) => { let x = el; while (x && x.parentElement !== r) x = x.parentElement; return x; };
      const wrap = (h, minExtra) => { // the lowest ancestor with some text besides the heading
        const own = clean(h.textContent).length;
        for (let x = h.parentElement; x && x !== doc.body; x = x.parentElement) {
          if (clean(x.textContent).length >= own + minExtra) return x;
        }
        return h.parentElement;
      };
      // A sibling card to leave out: the highest ancestor of its heading that holds none of `keep`.
      const leave = new Set();
      for (const h of heads) {
        if (keep.includes(h) || !LEAVE.test(clean(h.textContent))) continue;
        let card = h;
        while (card.parentElement && card.parentElement !== doc.body && !keep.some((k) => card.parentElement.contains(k))) card = card.parentElement;
        leave.add(card);
      }
      const skip = (el) => leave.has(el);
      let top = null;
      let desc = null;
      if (h1 && h1 !== about && !h1.contains(about) && !about.contains(h1)) {
        const r = lca(h1, about);
        top = childOn(r, h1);
        desc = childOn(r, about);
      } else {
        desc = wrap(about, 200);
      }
      // The company: the top card's company link, else the tab title "<title> | <company> | LinkedIn".
      let company = null;
      const link = all('a[href*="/company/"]').find((a) => visible(a) && clean(a.textContent)
        && ![...leave].some((c) => c.contains(a)));
      if (link) company = clean(link.textContent);
      if (!company) {
        const t = String(doc.title || '').replace(/^\[\d+\]\s*/, '').split('|').map((x) => x.trim()).filter(Boolean);
        if (t.length >= 3 && /linkedin/i.test(t[t.length - 1])) company = t[t.length - 2];
      }
      out.company = company;
      // The top card gives five fields only — title, company, location, work mode, rate; never
      // what changes from day to day (posted N days ago, the number of applicants, Premium).
      const parts = [];
      if (top) {
        const strip = (x) => clean(String(x).replace(/\*\*|^#+\s*|^[-•]\s+/g, ''));
        // Segments: the visible text of each text node of the card (never a button's), split at "·".
        const segs = [];
        const collect = (el) => {
          for (const n of Array.from(el.childNodes || [])) {
            if (n.nodeType === 3) {
              for (const part of String(n.textContent || '').split(/[·•]/)) { const t = strip(part); if (t) segs.push(t); }
            } else if (n.nodeType === 1) {
              const tag = String(n.localName || n.tagName || '').toLowerCase();
              // Buttons too: LinkedIn draws the work mode and the rate as "pills"; their labels that
              // are actions ("Easy Apply", "Save") are left out below as VARIABLE.
              if (['script', 'style', 'svg', 'img'].includes(tag) || skip(n) || !visible(n)) continue;
              collect(n);
            }
          }
        };
        collect(top);
        const MODE = /^(remote|hybrid|on-?site|in office|zdaln[aie]e?|zdalnie|hybrydow[aoy]|hybrydowo|stacjonarn[aiy]e?|stacjonarnie|praca (zdalna|hybrydowa|stacjonarna)|w biurze)$/i;
        const RATE = /(\$|€|£|\bzł\b|\bpln\b|\beur\b|\busd\b|\bgbp\b)|\d\s*(k|tys\.?)?\s*\/\s*(hr|h|yr|year|mo|month|godz|mies)/i;
        const VARIABLE = /(\bago\b|\btemu\b|reposted|posted|opublikowan|ponownie|applicant|kandydat|aplikacj|clicked apply|promoted|promowan|actively|aktywnie|premium|easy apply|łatwe aplikowanie|\bsave\b|zapisz|connections?|kontakt)/i;
        const title = h1 ? clean(h1.textContent) : null;
        let location = null;
        let mode = null;
        let rate = null;
        for (const x of segs) {
          if (x === title || x === company || VARIABLE.test(x)) continue;
          if (!mode && MODE.test(x)) mode = x;
          else if (!rate && RATE.test(x)) rate = x;
          else if (!location && (/,/.test(x) || /\b(poland|polska|europe|emea|remote|cała polska)\b/i.test(x))
            && !/^(skills|umiejętności|kwalifikacje)\b|\+\d+\s*(more|więcej)/i.test(x)) location = x;
        }
        // No comma and no country (a bare "Kraków"): the first short segment that is nothing else.
        if (!location) {
          location = segs.find((x) => x !== title && x !== company && !VARIABLE.test(x) && !MODE.test(x) && !RATE.test(x)
            && x.length <= 40 && !/[:+]|\d{3,}/.test(x) && !/^(skills|umiejętności)\b/i.test(x)) ?? null;
        }
        const missing = [['title', title], ['company', company], ['location', location], ['work mode', mode], ['rate', rate]]
          .filter(([, v]) => !v).map(([k]) => k);
        if (missing.length) out.warnings.push(`LinkedIn top card: no ${missing.join(', ')} found — check the copy (rate: often not shown)`);
        const head = [title ? `## ${title}` : null, company, [location, mode, rate].filter(Boolean).join(' · ') || null];
        parts.push(head.filter(Boolean).join('\n'));
      }
      parts.push(W(desc, { skip }));
      if (req && !desc.contains(req) && !(top && top.contains(req))) parts.push(W(wrap(req, 20), { skip }));
      for (const b of all('button, [role="button"], a', desc)) {
        if (visible(b) && MORE.test(clean(b.textContent))) { out.collapsed = true; break; }
      }
      let text = block(parts);
      // The company's name belongs in the copy (the "About the company" panel does not).
      if (company && text.trim() && !text.toLowerCase().includes(company.toLowerCase())) text = `${company}\n\n${text}`;
      if (text.trim()) { out.method = 'linkedin'; out.selector = 'headings: About the job'; out.text = text; }
    } else {
      out.warnings.push('no "About the job" heading on the page');
    }
  }

  // ---------------------------------------------------------- 2. the board's selectors
  if (!out.method) {
    for (const sel of Array.isArray(o.selector) ? o.selector : []) {
      let els;
      try { els = Array.from(doc.querySelectorAll(sel)); } catch { out.warnings.push(`invalid selector: ${sel}`); continue; }
      els = els.filter((e) => !els.some((x) => x !== e && x.contains(e)));
      const text = block(els.map((e) => W(e)));
      if (text.trim()) { out.method = 'selector'; out.selector = sel; out.text = text; break; }
    }
    if (!out.method && Array.isArray(o.selector) && o.selector.length) out.warnings.push('no posting.selector matched');
    // A selector that caught a small piece (the DOM changed): the next methods are tried, and the
    // piece is kept only when they find nothing longer.
    if (out.method === 'selector' && clean(out.text).length < 300) {
      out.small = { method: out.method, selector: out.selector, text: out.text };
      out.warnings.push(`posting.selector ${out.selector} caught only ${clean(out.text).length} characters — trying JSON-LD and the heuristic`);
      out.method = null; out.selector = null; out.text = '';
    }
  }

  // ---------------------------------------------------------- 3. JSON-LD
  if (!out.method && out.jsonld) { out.method = 'jsonld'; out.selector = 'script[type="application/ld+json"] JobPosting.description'; out.text = out.jsonld.text; }

  // ---------------------------------------------------------- 4. heuristic
  if (!out.method && doc.body) {
    const SECTION = /^(requirements?|wymagania|nasze wymagania|oczekiwania|obowiązki|zakres obowiązków|twoje zadania|zadania|responsibilities|your responsibilities|what you('|’)ll do|about the role|o roli|opis stanowiska|job description|opis oferty|description|qualifications|kwalifikacje|we offer|oferujemy|co oferujemy|what we offer|benefits|benefity|must have|nice to have|tech stack)\b/i;
    const OUTSIDE = 'nav, aside, footer, [role="dialog"], [role="navigation"], [role="complementary"], [role="contentinfo"], [role="alertdialog"]';
    const starts = [];
    if (h1) starts.push(h1);
    for (const el of all('h2, h3, h4, h5, [role="heading"], strong, b, dt')) {
      const t = clean(el.textContent);
      if (t.length <= 60 && SECTION.test(t) && visible(el)) starts.push(el);
      if (starts.length >= 30) break;
    }
    const seen = new Map();
    let best = null;
    for (const s of starts) {
      let level = 0;
      for (let a = s.parentElement; a && a !== doc.body && a !== doc.documentElement && level < 10; a = a.parentElement, level++) {
        if (a.closest && a.closest(OUTSIDE)) continue;
        const ph = a.closest && a.closest('header');
        if (ph && !(ph.parentElement && ph.parentElement.closest && ph.parentElement.closest('main, article, section'))) continue;
        let sc = seen.get(a);
        if (!sc) {
          const r = W(a, { stats: true });
          const ratio = r.chars ? r.linkChars / r.chars : 1;
          sc = { el: a, text: r.text, score: (r.chars - r.linkChars) * Math.pow(1 - ratio, 3) * Math.pow(0.97, level) };
          seen.set(a, sc);
        }
        if (!best || sc.score > best.score) best = sc;
      }
    }
    if (best && best.text.trim()) {
      out.method = 'heuristic';
      const el = best.el;
      out.selector = `${String(el.localName || el.tagName || '').toLowerCase()}${el.id ? `#${el.id}` : ''}`;
      out.text = best.text;
    }
  }
  if (out.small) {
    // The board's own piece wins unless another method found clearly more (a full copy).
    const smallLen = clean(out.small.text).length;
    if (!out.method || clean(out.text).length < Math.max(300, 1.5 * smallLen)) {
      out.method = out.small.method; out.selector = out.small.selector; out.text = out.small.text;
    }
    out.small = undefined;
  }

  // ---------------------------------------------------------- lines that change from day to day
  // The board's posting.drop_lines and the generic ones: "posted 3 days ago", "valid for 12 more
  // days", "47 applicants" — a whole line matching one of them is left out of the copy, so the same
  // posting gives the same copy tomorrow.
  const drops = [];
  for (const src of Array.isArray(o.drop_lines) ? o.drop_lines : []) {
    try { drops.push(new RegExp(src, 'i')); } catch { out.warnings.push(`invalid drop_lines pattern: ${src}`); }
  }
  if (drops.length && out.text) {
    const bare = (l) => clean(l.replace(/\*\*|\*|^\s*(#+|[-•]|\d+\.)\s+/g, ''));
    const lines = out.text.split('\n');
    const kept = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!(bare(l) && drops.some((re) => re.test(bare(l))))) { kept.push(l); continue; }
      // A dropped list item's continuation line takes over its marker, instead of dangling.
      const m = /^(\s*)([-•]|\d+\.)\s+/.exec(l);
      const next = lines[i + 1];
      if (m && next !== undefined && /^\s+\S/.test(next) && !/^\s*([-•]|\d+\.)\s/.test(next)) {
        lines[i + 1] = `${m[1]}${m[2]} ${next.trim()}`;
      }
    }
    out.text = kept.join('\n');
  }
  return out;
}

/**
 * Lines that change from day to day on any board, left out of every copy (a board adds its own in
 * boards.json posting.drop_lines): relative publication times, application counters, view counters.
 * A line is dropped only when it is nothing but such a phrase (anchored), never a sentence of the
 * posting that happens to contain one of its words.
 */
export const GENERIC_DROP_LINES = [
  '^(posted|reposted|published|opublikowan[ay]|dodan[ay]|odświeżon[ay])?\\s*(about\\s+)?\\d+\\s*(minut[aey]?|minutes?|godzin[ay]?|hours?|dni|dzień|days?|tygodni[ae]?|weeks?|miesi[ąę]c[ye]?|months?)\\s+(ago|temu)\\.?$',
  '^(over\\s+|ponad\\s+)?\\d+\\s+(applicants|people clicked apply|kandydatów|aplikacj[ia]|osób aplikowało)\\.?$',
  '^\\d+\\s+(views|wyświetle[nń]|odsłon)\\.?$',
];

/** The source of the walker, to put into a Runtime.evaluate expression. */
export const WALKER_SOURCE = walkPosting.toString();
export const PAGE_SOURCE = pagePosting.toString();

/**
 * The Runtime.evaluate expression that reads the posting of the open page (read only), for the
 * board's `posting` block: {selector: [css], exclude: [css], jsonld, strategy}. Returns what
 * pagePosting returns.
 */
export function pageExpression(posting = {}) {
  const opts = {
    selector: Array.isArray(posting.selector) ? posting.selector : [],
    exclude: Array.isArray(posting.exclude) ? posting.exclude : [],
    jsonld: posting.jsonld !== false,
    strategy: posting.strategy ?? null,
    drop_lines: [...GENERIC_DROP_LINES, ...(Array.isArray(posting.drop_lines) ? posting.drop_lines : [])],
  };
  return `(${PAGE_SOURCE})(${JSON.stringify(opts)}, ${WALKER_SOURCE}, {
  document: document,
  location: location,
  performance: typeof performance !== 'undefined' ? performance : null,
  DOMParser: typeof DOMParser !== 'undefined' ? DOMParser : null,
  getComputedStyle: typeof getComputedStyle === 'function' ? (el) => getComputedStyle(el) : null
})`;
}
