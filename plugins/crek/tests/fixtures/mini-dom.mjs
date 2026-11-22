// SPDX-License-Identifier: GPL-3.0-only
// A tiny DOM for the posting walker tests — test-only, not a general HTML parser. Enough of the
// standard API for crek-posting-walker.mjs: nodeType, localName, childNodes, children,
// parentElement, getAttribute, hidden, textContent, innerText (roughly), contains, matches,
// querySelector(All), closest, a CSS selector engine (compound selectors, the four combinators,
// :first-child, :last-child, :nth-child, :not, :is, :has) and getComputedStyle (default display
// per tag, inline style attributes, inheritance of visibility / font-weight / font-style /
// white-space, flex and grid items blockified as in a browser).

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title']);
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section',
  'table', 'ul']);
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', bdquo: '„', bull: '•', oacute: 'ó', eacute: 'é', copy: '©',
};
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return ENTITIES[e.toLowerCase()] ?? m;
});

class Node {
  constructor(type) { this.nodeType = type; this.parentNode = null; this.childNodes = []; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get textContent() { return this.childNodes.map((n) => (n.nodeType === 8 ? '' : n.textContent)).join(''); }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  append(n) { n.parentNode = this; this.childNodes.push(n); return n; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  *descendants() {
    for (const c of this.childNodes) {
      if (c.nodeType !== 1) continue;
      yield c;
      yield* c.descendants();
    }
  }
  querySelectorAll(sel) {
    const list = parseSelectorList(sel);
    return [...this.descendants()].filter((el) => matchList(el, list));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}

class Text extends Node {
  constructor(data) { super(3); this.data = data; }
  get nodeValue() { return this.data; }
  get textContent() { return this.data; }
}

class Comment extends Node {
  constructor(data) { super(8); this.data = data; }
  get textContent() { return ''; }
}

class Element extends Node {
  constructor(tag, attrs = new Map()) { super(1); this.localName = tag; this.tagName = tag.toUpperCase(); this.attrs = attrs; }
  getAttribute(n) { const k = String(n).toLowerCase(); return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(n) { return this.attrs.has(String(n).toLowerCase()); }
  get id() { return this.getAttribute('id') ?? ''; }
  get hidden() { return this.hasAttribute('hidden'); }
  get innerText() {
    if (['script', 'style', 'template', 'head', 'noscript'].includes(this.localName)) return '';
    return this.childNodes.map((n) => (n.nodeType === 1 ? n.innerText : n.nodeType === 3 ? n.data : '')).join('');
  }
  matches(sel) { return matchList(this, parseSelectorList(sel)); }
  closest(sel) {
    const list = parseSelectorList(sel);
    for (let x = this; x && x.nodeType === 1; x = x.parentNode) if (matchList(x, list)) return x;
    return null;
  }
}

class Document extends Node {
  constructor() { super(9); }
  get documentElement() { return this.children[0] ?? null; }
  get body() { return this.documentElement?.children.find((e) => e.localName === 'body') ?? null; }
  get head() { return this.documentElement?.children.find((e) => e.localName === 'head') ?? null; }
  get title() { return this.querySelector('title')?.textContent.trim() ?? ''; }
}

/** Parse an HTML document (or fragment: it goes into <body>). */
export function parseHtml(html) {
  const root = new Node(11);
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const closeTo = (tag, stopAt = []) => {
    for (let i = stack.length - 1; i > 0; i--) {
      const t = stack[i].localName;
      if (stopAt.includes(t)) return false;
      if (t === tag) { stack.length = i; return true; }
    }
    return false;
  };
  let i = 0;
  const s = String(html);
  while (i < s.length) {
    if (s.startsWith('<!--', i)) {
      const e = s.indexOf('-->', i + 4);
      top().append(new Comment(s.slice(i + 4, e < 0 ? s.length : e)));
      i = e < 0 ? s.length : e + 3;
    } else if (s.startsWith('<!', i) || s.startsWith('<?', i)) {
      i = s.indexOf('>', i) + 1 || s.length;
    } else if (s.startsWith('</', i)) {
      const e = s.indexOf('>', i);
      const tag = s.slice(i + 2, e).trim().toLowerCase();
      closeTo(tag);
      i = e + 1;
    } else if (s[i] === '<' && /[a-zA-Z]/.test(s[i + 1] ?? '')) {
      const m = /^<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/.exec(s.slice(i));
      if (!m) { top().append(new Text(s[i])); i++; continue; }
      const tag = m[1].toLowerCase();
      const attrs = new Map();
      for (const a of m[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        attrs.set(a[1].toLowerCase(), decode(a[2] ?? a[3] ?? a[4] ?? ''));
      }
      i += m[0].length;
      if (CLOSES_P.has(tag)) closeTo('p', ['div', 'section', 'article', 'li', 'td', 'th', 'body']);
      if (tag === 'li') closeTo('li', ['ul', 'ol', 'menu']);
      if (tag === 'dt' || tag === 'dd') { closeTo('dt', ['dl']); closeTo('dd', ['dl']); }
      if (tag === 'td' || tag === 'th') { closeTo('td', ['tr', 'table']); closeTo('th', ['tr', 'table']); }
      if (tag === 'tr') closeTo('tr', ['table', 'tbody', 'thead', 'tfoot']);
      const el = top().append(new Element(tag, attrs));
      if (VOID.has(tag) || m[3]) continue;
      if (RAW.has(tag)) {
        const e = s.toLowerCase().indexOf(`</${tag}`, i);
        const end = e < 0 ? s.length : e;
        const raw = s.slice(i, end);
        if (raw) el.append(new Text(tag === 'script' || tag === 'style' ? raw : decode(raw)));
        i = e < 0 ? s.length : s.indexOf('>', e) + 1;
        continue;
      }
      stack.push(el);
    } else {
      const e = s.indexOf('<', i + 1);
      const end = e < 0 ? s.length : e;
      top().append(new Text(decode(s.slice(i, end))));
      i = end;
    }
  }
  // <html><head/><body/></html> around whatever was parsed.
  const doc = new Document();
  let htmlEl = root.children.find((e) => e.localName === 'html');
  if (!htmlEl) {
    htmlEl = new Element('html');
    const body = new Element('body');
    const head = new Element('head');
    for (const n of root.childNodes) (n.nodeType === 1 && ['title', 'meta', 'link', 'style'].includes(n.localName) ? head : body).append(n);
    htmlEl.append(head);
    htmlEl.append(body);
  }
  doc.append(htmlEl);
  if (!htmlEl.children.some((e) => e.localName === 'body')) {
    const body = new Element('body');
    for (const n of htmlEl.childNodes.filter((x) => !(x.nodeType === 1 && x.localName === 'head'))) body.append(n);
    htmlEl.childNodes = htmlEl.childNodes.filter((x) => x.nodeType === 1 && x.localName === 'head');
    htmlEl.append(body);
  }
  return doc;
}

export class FakeDOMParser {
  parseFromString(s) { return parseHtml(s); }
}

// ---------------------------------------------------------------- selectors

const cache = new Map();
export function parseSelectorList(src) {
  if (cache.has(src)) return cache.get(src);
  const list = parse(String(src), false);
  cache.set(src, list);
  return list;
}

function parse(src, relative) {
  let i = 0;
  const peek = () => src[i];
  const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  const fail = () => { throw new SyntaxError(`bad selector: ${src}`); };
  const ident = () => {
    const m = /^-?[_a-zA-Z -￿][_a-zA-Z0-9 -￿-]*/.exec(src.slice(i));
    if (!m) fail();
    i += m[0].length;
    return m[0];
  };
  const compound = () => {
    const c = { tag: null, id: null, classes: [], attrs: [], pseudos: [] };
    let any = false;
    if (peek() === '*') { i++; c.tag = '*'; any = true; } else if (/[a-zA-Z]/.test(peek() ?? '')) { c.tag = ident().toLowerCase(); any = true; }
    for (;;) {
      const ch = peek();
      if (ch === '#') { i++; c.id = ident(); } else if (ch === '.') { i++; c.classes.push(ident()); } else if (ch === '[') {
        i++; ws();
        const name = ident().toLowerCase();
        ws();
        let op = null; let val = null; let flag = false;
        if (peek() !== ']') {
          const m = /^([~|^$*]?=)/.exec(src.slice(i));
          if (!m) fail();
          op = m[1]; i += op.length; ws();
          if (peek() === '"' || peek() === "'") { const q = src[i++]; const e = src.indexOf(q, i); if (e < 0) fail(); val = src.slice(i, e); i = e + 1; } else val = ident();
          ws();
          if (/[iIsS]/.test(peek() ?? '') && /[\s\]]/.test(src[i + 1] ?? '')) { flag = /[iI]/.test(src[i]); i++; ws(); }
        }
        if (src[i++] !== ']') fail();
        c.attrs.push({ name, op, val, flag });
      } else if (ch === ':') {
        i++;
        if (peek() === ':') fail();
        const name = ident().toLowerCase();
        let arg = null;
        if (peek() === '(') {
          i++;
          let depth = 1; let j = i;
          while (j < src.length && depth) { if (src[j] === '(') depth++; else if (src[j] === ')') depth--; j++; }
          if (depth) fail();
          arg = src.slice(i, j - 1);
          i = j;
        }
        if (name === 'not' || name === 'is' || name === 'where') arg = parse(arg, false);
        else if (name === 'has') arg = parse(arg, true);
        else if (name === 'nth-child' || name === 'nth-last-child') arg = nth(arg);
        else if (!['first-child', 'last-child', 'only-child', 'empty', 'root'].includes(name)) fail();
        c.pseudos.push({ name, arg });
      } else break;
      any = true;
    }
    if (!any) fail();
    return c;
  };
  const complex = () => {
    const parts = [];
    ws();
    let comb = ' ';
    if (relative && /[>+~]/.test(peek() ?? '')) { comb = src[i++]; ws(); }
    for (;;) {
      parts.push({ comb, c: compound() });
      const before = i;
      ws();
      const ch = peek();
      if (ch === undefined || ch === ',') break;
      if (/[>+~]/.test(ch)) { comb = ch; i++; ws(); } else if (i > before) comb = ' '; else fail();
    }
    return parts;
  };
  const list = [];
  for (;;) {
    list.push(complex());
    ws();
    if (peek() === ',') { i++; continue; }
    if (i >= src.length) break;
    fail();
  }
  return list;
}

function nth(arg) {
  const a = String(arg).replace(/\s+/g, '').toLowerCase();
  if (a === 'odd') return { a: 2, b: 1 };
  if (a === 'even') return { a: 2, b: 0 };
  const m = /^([+-]?\d*)n([+-]\d+)?$/.exec(a);
  if (m) return { a: m[1] === '' || m[1] === '+' ? 1 : m[1] === '-' ? -1 : Number(m[1]), b: Number(m[2] ?? 0) };
  if (/^[+-]?\d+$/.test(a)) return { a: 0, b: Number(a) };
  throw new SyntaxError(`bad nth: ${arg}`);
}

const siblings = (el) => (el.parentNode ? el.parentNode.children : [el]);
function matchNth({ a, b }, idx) {
  if (a === 0) return idx === b;
  const n = (idx - b) / a;
  return Number.isInteger(n) && n >= 0;
}

function matchCompound(el, c) {
  if (el.nodeType !== 1) return false;
  if (c.tag && c.tag !== '*' && el.localName !== c.tag) return false;
  if (c.id && el.getAttribute('id') !== c.id) return false;
  const cls = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
  if (c.classes.some((x) => !cls.includes(x))) return false;
  for (const at of c.attrs) {
    let v = el.getAttribute(at.name);
    if (v === null) return false;
    if (!at.op) continue;
    let want = at.val;
    if (at.flag) { v = v.toLowerCase(); want = want.toLowerCase(); }
    const ok = at.op === '=' ? v === want
      : at.op === '~=' ? v.split(/\s+/).includes(want)
        : at.op === '^=' ? want !== '' && v.startsWith(want)
          : at.op === '$=' ? want !== '' && v.endsWith(want)
            : at.op === '*=' ? want !== '' && v.includes(want)
              : v === want || v.startsWith(`${want}-`);
    if (!ok) return false;
  }
  for (const p of c.pseudos) {
    const sib = siblings(el);
    const idx = sib.indexOf(el) + 1;
    if (p.name === 'first-child' && idx !== 1) return false;
    if (p.name === 'last-child' && idx !== sib.length) return false;
    if (p.name === 'only-child' && sib.length !== 1) return false;
    if (p.name === 'empty' && el.childNodes.some((n) => n.nodeType === 1 || (n.nodeType === 3 && n.data))) return false;
    if (p.name === 'root' && el.parentNode?.nodeType !== 9) return false;
    if (p.name === 'nth-child' && !matchNth(p.arg, idx)) return false;
    if (p.name === 'nth-last-child' && !matchNth(p.arg, sib.length - idx + 1)) return false;
    if (p.name === 'not' && matchList(el, p.arg)) return false;
    if ((p.name === 'is' || p.name === 'where') && !matchList(el, p.arg)) return false;
    if (p.name === 'has' && !p.arg.some((rel) => hasRelative(el, rel))) return false;
  }
  return true;
}

function related(comb, x, scope) {
  if (comb === '>') return x.parentNode === scope;
  if (comb === ' ') return x !== scope && scope.contains(x);
  const sib = siblings(x);
  const k = sib.indexOf(x);
  if (comb === '+') return k > 0 && sib[k - 1] === scope;
  return sib.slice(0, k).includes(scope);
}

function matchComplex(el, parts, k, scope) {
  if (!matchCompound(el, parts[k].c)) return false;
  if (k === 0) return scope ? related(parts[0].comb, el, scope) : true;
  const comb = parts[k].comb;
  if (comb === '>') { const p = el.parentElement; return !!p && matchComplex(p, parts, k - 1, scope); }
  if (comb === ' ') {
    for (let p = el.parentElement; p; p = p.parentElement) if (matchComplex(p, parts, k - 1, scope)) return true;
    return false;
  }
  const sib = siblings(el);
  const at = sib.indexOf(el);
  if (comb === '+') return at > 0 && matchComplex(sib[at - 1], parts, k - 1, scope);
  return sib.slice(0, at).some((x) => matchComplex(x, parts, k - 1, scope));
}

function hasRelative(el, parts) {
  const pool = /[+~]/.test(parts[0].comb)
    ? (el.parentNode ? [...el.parentNode.descendants()] : [])
    : [...el.descendants()];
  return pool.some((x) => matchComplex(x, parts, parts.length - 1, el));
}

function matchList(el, list) { return list.some((parts) => matchComplex(el, parts, parts.length - 1, null)); }

// ---------------------------------------------------------------- computed style

const DISPLAY = {
  address: 'block', article: 'block', aside: 'block', blockquote: 'block', body: 'block', dd: 'block',
  details: 'block', div: 'block', dl: 'block', dt: 'block', fieldset: 'block', figcaption: 'block',
  figure: 'block', footer: 'block', form: 'block', h1: 'block', h2: 'block', h3: 'block', h4: 'block',
  h5: 'block', h6: 'block', header: 'block', hr: 'block', html: 'block', li: 'list-item', main: 'block',
  nav: 'block', ol: 'block', p: 'block', pre: 'block', section: 'block', summary: 'block', ul: 'block',
  table: 'table', caption: 'table-caption', thead: 'table-header-group', tbody: 'table-row-group',
  tfoot: 'table-footer-group', tr: 'table-row', td: 'table-cell', th: 'table-cell', head: 'none',
  script: 'none', style: 'none', template: 'none', title: 'none', meta: 'none', link: 'none', noscript: 'none',
};
const BOLD = new Set(['b', 'strong', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const ITALIC = new Set(['i', 'em', 'cite', 'var', 'dfn', 'address']);

const inlineStyle = (el) => {
  const out = {};
  for (const decl of String(el.getAttribute('style') ?? '').split(';')) {
    const k = decl.indexOf(':');
    if (k > 0) out[decl.slice(0, k).trim().toLowerCase()] = decl.slice(k + 1).trim();
  }
  return out;
};

const styles = new WeakMap();
/** getComputedStyle for the fake DOM. */
export function getComputedStyle(el) {
  if (styles.has(el)) return styles.get(el);
  const own = inlineStyle(el);
  const parent = el.parentElement ? getComputedStyle(el.parentElement) : null;
  const tag = el.localName;
  let display = own.display ?? DISPLAY[tag] ?? 'inline';
  if (parent && /^(inline-)?(flex|grid)$/.test(parent.display) && /^inline/.test(display)) display = 'block';
  const cs = {
    display,
    visibility: own.visibility ?? parent?.visibility ?? 'visible',
    fontWeight: own['font-weight'] ?? (BOLD.has(tag) ? '700' : parent?.fontWeight ?? '400'),
    fontStyle: own['font-style'] ?? (ITALIC.has(tag) ? 'italic' : parent?.fontStyle ?? 'normal'),
    whiteSpace: own['white-space'] ?? (tag === 'pre' ? 'pre' : parent?.whiteSpace ?? 'normal'),
    position: own.position ?? 'static',
    clip: own.clip ?? 'auto',
    clipPath: own['clip-path'] ?? 'none',
    width: own.width ?? 'auto',
    height: own.height ?? 'auto',
    overflow: own.overflow ?? 'visible',
  };
  styles.set(el, cs);
  return cs;
}

/** What a page expression sees: document, location, performance, DOMParser, getComputedStyle. */
export function pageEnv(html, url, { status = 200 } = {}) {
  const document = parseHtml(html);
  const u = new URL(url);
  return {
    document,
    location: { href: u.href, hostname: u.hostname },
    performance: { getEntriesByType: (t) => (t === 'navigation' ? [{ responseStatus: status }] : []) },
    DOMParser: FakeDOMParser,
    getComputedStyle,
  };
}

/** Run a Runtime.evaluate expression against a fake page: the expression sees only the page's globals. */
export function evaluateIn(env, expression) {
  // eslint-disable-next-line no-new-func
  const fn = new Function('document', 'location', 'performance', 'DOMParser', 'getComputedStyle', `return (${expression});`);
  return fn(env.document, env.location, env.performance, env.DOMParser, env.getComputedStyle);
}
