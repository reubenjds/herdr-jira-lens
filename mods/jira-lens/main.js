// Jira Lens: read the Jira ticket behind the terminal you're in. Read-only: it never writes to Jira.
//   Lists the ticket in the focused pane's branch (PROJ-123-fix-x) first, then keys seen on that
//   terminal's screen and the tickets you read there recently. Type a key or paste a /browse/ link and press Enter.
//   Enter        read the typed key, or the highlighted suggestion
//   Cmd+Enter    open the ticket in Jira
//   Cmd+R        refetch
//   Esc          back to the previous ticket, then close
//   ← or ⌘[      back (← only when nothing is typed)
// Reads through jira.js (GET only, via curl). Setup: ~/.config/jira-lens/config.json; see jira.js.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { hc, theme, props, closeOverlay, checking, focused, panes, settings } from "herdr";
import * as jira from "./jira.js";

// Branches and typed text: any key, e.g. feature/PROJ-12-fix-x.
const KEY = /\b([A-Za-z][A-Za-z0-9]{1,9}-\d{1,7})\b/g;
// Screens: uppercase and not inside a path or a longer word (/tmp/build-2/, foo-ABC-1).
const SCREEN_KEY = /(?<![\w/.-])([A-Z][A-Z0-9]{1,9}-\d{1,7})(?![\w/])/g;
// Things that look like keys on a screen and aren't tickets.
const NOT_JIRA = new Set(["UTF", "SHA", "MD", "ISO", "HTTP", "TLS", "AES", "RSA", "CVE", "GHSA", "CWE", "ARM", "X86", "SSE", "GPT", "PDF", "ECDSA", "ED", "RFC", "IPV", "TCP", "UDP", "AMD", "NODE", "PYTHON", "GO", "JAVA", "JDK", "PR", "V", "UTC", "GMT", "EKS", "AWS", "HS", "TS", "CSS", "HTML", "JSON", "YAML", "SQL", "OAUTH", "SAML", "SCIM"]);
const FRESH = 60_000; // older than this, a shown ticket refetches in the background
const TITLES_FRESH = 5 * 60_000;
// Tickets and suggestion titles, kept across opens (same VM) and restarts (localStorage), so a
// ticket you've seen shows at once and refreshes behind it.
function store() {
  const sym = Symbol.for("jira-lens.store.v1");
  // A store made by an older version of this file (same VM) may lack newer maps.
  if (globalThis[sym]) { globalThis[sym].children ??= new Map(); return globalThis[sym]; }
  let v = null;
  try { v = JSON.parse(localStorage.getItem("store") ?? "null"); } catch {}
  return (globalThis[sym] = { issues: new Map(v?.issues ?? []), titles: new Map(v?.titles ?? []), children: new Map(v?.children ?? []) });
}
function saveStore() {
  const st = store(), newest = (m, n) => [...m].sort((a, b) => b[1].at - a[1].at).slice(0, n);
  try { localStorage.setItem("store", JSON.stringify({ issues: newest(st.issues, 25), titles: newest(st.titles, 200), children: newest(st.children, 25) })); } catch {}
}
function remember(data) {
  const st = store(), at = Date.now();
  st.issues.set(data.key, { at, data });
  st.titles.set(data.key, { at, summary: data.summary, status: data.status, statusCategory: data.statusCategory, type: data.type });
}
const ago = (iso) => {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 60) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toISOString().slice(0, 10);
};
const keysIn = (text, { upper = false } = {}) => {
  const seen = new Set();
  for (const m of text.matchAll(upper ? SCREEN_KEY : KEY)) {
    const k = m[1].toUpperCase();
    if (!NOT_JIRA.has(k.split("-")[0])) seen.add(k);
  }
  return [...seen];
};
// Recent tickets per terminal, so one agent's tickets don't show up in another's list.
// { terminal: { at, keys } }. Ticket contents (store) stay shared: a ticket reads the same anywhere.
const recentAll = () => { try { const v = JSON.parse(localStorage.getItem("recentByTerminal") ?? "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } };
const recent = (term) => (term && recentAll()[term]?.keys) || [];
// Keys last seen on each terminal's screen, shown at once next time while the screen is reread.
const screenAll = () => { try { const v = JSON.parse(localStorage.getItem("screenByTerminal") ?? "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } };
const screenSeen = (term) => (term && screenAll()[term]?.keys) || [];
function rememberScreen(term, keys) {
  const all = screenAll();
  all[term] = { at: Date.now(), keys };
  const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 40);
  try { localStorage.setItem("screenByTerminal", JSON.stringify(Object.fromEntries(keep))); } catch {}
}

const ICON = (name) => `mods/jira-lens/${name}.svg`;
const initials = (n) => (n ?? "?").replace(/[^\p{L}\s'-]/gu, "").split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase() || "?";
const DESC_BLOCKS = 10;
const CHILDREN_SHOWN = 8;
const LIST = ""; // a stack entry for the suggestion list, so Back returns to it
// Child issues sort in progress first, then to do, then done.
const CAT_ORDER = { indeterminate: 0, new: 1, done: 2 };

export default class JiraLens extends View {
  init(_props, cx) {
    this.missing = new Set(); // suggestion keys Jira didn't return
    this.refreshing = null; // key refetching behind a cached view
    this.issue = null;
    this.error = null;
    this.loading = null; // key being fetched
    this.stack = []; // keys read before this one, for Esc
    this.suggest = []; // [{ key, why }]
    this.at = 0;
    this.longDesc = false;
    this.copied = null;
    this.input = InputState.new({ placeholder: "Jump to a ticket: PROJ-123 or a Jira link" });
    this.input.on("change", (_e, cx) => { this.at = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    if (checking()) return;
    cx.spawn(async (cx) => { try { await jira.loadConfig(); } catch (e) { this.noteSetup(e); cx.notify(); } });
    this.discover(cx);
  }

  // The ticket for the focused pane: its branch first, else what the screen shows, else recent.
  discover(cx) {
    const f = focused();
    this.term = f?.terminal ?? null;
    const term = this.term;
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const fromBranch = pane?.branch ? keysIn(pane.branch)[0] : null;
    // Rows in order: branch, on screen, recent. The first frame uses what this terminal showed last
    // time; `hc read` can take seconds on a terminal it hasn't read lately, so it only refreshes them.
    const rows = (screenKeys) => {
      const seen = screenKeys.filter((k) => k !== fromBranch);
      const onScreen = new Set(seen);
      return [
        ...(fromBranch ? [{ key: fromBranch, why: "branch" }] : []),
        ...seen.map((key) => ({ key, why: "on screen" })),
        ...recent(term).filter((k) => k !== fromBranch && !onScreen.has(k)).map((key) => ({ key, why: "recent" })),
      ];
    };
    this.suggest = rows(screenSeen(term));
    // The branch ticket is the first, highlighted row (Enter opens it), fetched quietly so that's instant.
    if (fromBranch) this.warm(fromBranch, cx);
    this.prefetch(cx);
    if (!term) return;
    this.discovering = true;
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["read", term, "--lines", "300"]);
        if (r.code === 0) {
          const keys = keysIn(r.stdout, { upper: true }).slice(-6).reverse();
          rememberScreen(term, keys);
          // If you've already arrowed to a row, keep it highlighted; otherwise the top row is.
          const was = this.visible()[this.at]?.key;
          this.suggest = rows(keys);
          const now = this.visible().findIndex((s) => s.key === was);
          this.at = this.moved && now >= 0 ? now : 0;
        }
      } catch {}
      this.discovering = false;
      cx.notify();
      this.prefetch(cx);
    });
  }


  // Titles and statuses for the suggestion list, in one Jira search. Read-only.
  prefetch(cx) {
    const titles = store().titles;
    this.inflight ??= new Set();
    const todo = this.suggest.map((s) => s.key)
      .filter((k) => !this.inflight.has(k) && !(titles.get(k)?.type && Date.now() - titles.get(k).at < TITLES_FRESH)).slice(0, 20);
    if (!todo.length) return;
    for (const k of todo) this.inflight.add(k);
    cx.spawn(async (cx) => {
      try {
        const got = await jira.summaries(todo), at = Date.now();
        for (const d of got) titles.set(d.key, { at, summary: d.summary, status: d.status, statusCategory: d.statusCategory, type: d.type });
        for (const k of todo) if (!got.some((d) => d.key === k) && !titles.has(k)) this.missing.add(k);
        saveStore();
      } catch (e) { this.noteSetup(e); }
      for (const k of todo) this.inflight.delete(k);
      cx.notify();
    });
  }

  // The suggestions as shown: screen and recent keys Jira doesn't return are dropped (an example, a
  // version string, a ticket you can't see), and typing filters by key or title. Rendering, arrows, Enter and clicks all use this list.
  visible() {
    const q = this.input.value().trim().toUpperCase();
    const titles = store().titles;
    return this.suggest
      .filter((s) => !(s.why !== "branch" && this.missing.has(s.key)))
      .filter((s) => !q || s.key.includes(q) || (titles.get(s.key)?.summary ?? "").toUpperCase().includes(q));
  }

  // Enter: a key in the typed text wins; otherwise the highlighted suggestion.
  submit(cx, key) {
    // Enter can arrive twice (the field's submit and the popup's key handler); act once.
    const now = Date.now();
    if (now - (this.lastSubmit ?? 0) < 200) return;
    this.lastSubmit = now;
    const typed = this.input.value().trim();
    key ??= keysIn(typed)[0] ?? this.visible()[this.at]?.key;
    if (!key) { if (typed) { this.error = "No ticket matches that. Type a key like PROJ-123."; cx.notify(); } return; }
    this.input.set_value("");
    this.read(key, cx, { push: true });
  }

  // Shows a cached ticket at once; fetches when there's none, or refetches behind it when it's stale.
  // While a new ticket loads, the current one stays on screen; if Jira refuses it, you stay where you were.
  read(key, cx, { push = false, force = false } = {}) {
    const hit = store().issues.get(key);
    const from = this.issue?.key;
    // A read still pending already pushed where it came from; don't push the same ticket twice.
    if (push && from !== key && !this.loading) this.stack.push(from ?? LIST);
    this.error = null;
    this.failedKey = null;
    this.copied = null;
    if (hit) {
      if (from !== key) { this.longDesc = false; this.longKids = false; this.scroll?.scroll_to_item(0); }
      this.issue = hit.data;
      this.loading = null;
      this.remember(key);
      if (!/sub-?task/i.test(hit.data.type ?? "")) this.children(key, cx, force);
      if (!force && Date.now() - hit.at < FRESH) { cx.notify(); return; }
      this.refreshing = key;
    } else {
      this.loading = key;
    }
    cx.notify();
    cx.spawn(async (cx) => {
      let failed = null;
      try {
        {
          const data = await jira.issue(key);
          remember(data);
          saveStore();
          if (!/sub-?task/i.test(data.type ?? "")) this.children(key, cx);
          if (this.loading === key) {
            // Arrived for a click: switch to it now.
            if (this.issue?.key !== key) { this.longDesc = false; this.scroll?.scroll_to_item(0); }
            this.issue = data;
            this.remember(key);
          } else if (this.issue?.key === key) this.issue = data; // background refresh
        }
      } catch (e) {
        failed = String(e?.message ?? e);
        this.noteSetup(e);
      }
      if (failed && this.loading === key) {
        this.error = `Couldn't open ${key}: ${failed}`;
        this.failedKey = key;
        // Undo the step back that this read pushed; you're still on the ticket you were reading.
        if (this.stack.at(-1) === (this.issue?.key ?? LIST)) this.stack.pop();
      }
      if (this.loading === key) this.loading = null;
      if (this.refreshing === key) this.refreshing = null;
      cx.notify();
    });
  }

  // Fetches a ticket into the cache without showing it.
  warm(key, cx) {
    const hit = store().issues.get(key);
    if (hit && Date.now() - hit.at < FRESH) return;
    cx.spawn(async (cx) => {
      try {
        remember(await jira.issue(key)); saveStore(); cx.notify();
      } catch (e) { if (this.noteSetup(e)) cx.notify(); }
    });
  }

  // Recent lists only tickets that opened.
  remember(key) {
    if (!this.term) return;
    const all = recentAll();
    all[this.term] = { at: Date.now(), keys: [key, ...recent(this.term).filter((k) => k !== key)].slice(0, 12) };
    const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 40);
    try { localStorage.setItem("recentByTerminal", JSON.stringify(Object.fromEntries(keep))); } catch {}
  }

  back(cx) {
    if (!this.stack.length) return this.close();
    const prev = this.stack.pop();
    if (prev !== LIST) return this.read(prev, cx);
    this.issue = null; this.loading = null; this.error = null; this.failedKey = null;
    this.scroll?.scroll_to_item(0);
    this.input.focus();
    cx.notify();
  }

  // Issues under this one (an epic's stories, a story's subtasks), fetched after the ticket shows.
  children(key, cx, force = false) {
    const st = store(), hit = st.children.get(key);
    this.kidsLoading ??= new Set();
    if (this.kidsLoading.has(key) || (!force && hit && Date.now() - hit.at < FRESH)) return;
    this.kidsLoading.add(key);
    cx.spawn(async (cx) => {
      try {
        const d = await jira.children(key), at = Date.now();
        st.children.set(key, { at, issues: d.issues, more: d.more });
        for (const c of d.issues) st.titles.set(c.key, { at, summary: c.summary, status: c.status, statusCategory: c.statusCategory, type: c.type });
        saveStore();
      } catch (e) { this.noteSetup(e); }
      this.kidsLoading.delete(key);
      cx.notify();
    });
  }

  // Missing config, token or email (or a rejected token) shows the setup card instead of row errors.
  noteSetup(e) {
    if (e?.kind !== "setup" && e?.kind !== "auth") return false;
    this.setup = e.message;
    return true;
  }

  close() { closeOverlay(props().overlay); }

  // The button shows "Copied" for a moment instead of a toast.
  copy(text, id, cx) {
    cx.write_to_clipboard(text);
    this.copied = id;
    cx.notify();
    cx.timer.after(1400, (cx) => { if (this.copied === id) { this.copied = null; cx.notify(); } });
  }

  // Jira's own colours by status category: green done, blue in progress, grey to do.
  tone(t, cat) {
    return { done: t.ansi2 ?? t.done, indeterminate: t.ansi4 ?? t.working }[cat] ?? t.muted;
  }

  // Issue types in Jira's colours, each with a letter, so an Epic never reads like a Story.
  typeStyle(t, type) {
    const n = (type ?? "").toLowerCase();
    const color = n === "epic" ? t.ansi5
      : n === "story" ? t.ansi2
      : n === "bug" ? t.ansi1
      : /sub-?task/.test(n) ? t.ansi6
      : n === "task" ? t.ansi4
      : n === "change" ? t.ansi3
      : /support|request|incident/.test(n) ? t.ansi6
      : t.muted;
    const glyph = /sub-?task/.test(n) ? "ST" : (type ?? "?").split(/[\s-]+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase() || "?";
    return { color: color ?? t.muted, glyph };
  }

  typeIcon(t, type, size = 16) {
    const { color, glyph } = this.typeStyle(t, type);
    return div().size(size).flex_none().rounded(4).flex().items_center().justify_center().bg(color)
      .text_size(glyph.length > 1 ? size * 0.46 : size * 0.6).font_bold().text_color(t.popover).child(glyph)
      .tooltip(type ?? "Unknown type");
  }

  // Icon plus the type's name in its colour, in a fixed-width column for list rows.
  typeTag(t, type, w = 92) {
    const { color } = this.typeStyle(t, type);
    return h_flex().flex_none().w(w).gap(6).items_center()
      .child(this.typeIcon(t, type, 16))
      .child(div().truncate().text_size(11.5).font_semibold().text_color(color).child(type ?? ""));
  }

  typeBadge(t, type) {
    const { color } = this.typeStyle(t, type);
    return h_flex().flex_none().gap(6).pl(3).pr(8).h(22).items_center().rounded(6).bg(color + "22")
      .child(this.typeIcon(t, type, 16))
      .child(div().text_size(11.5).font_semibold().text_color(color).child(type ?? "Unknown"));
  }

  // Status chip: a soft tint of the status colour, label in the normal text colour, a ring once done.
  pill(t, label, color, done = false) {
    return h_flex().relative().flex_none().gap(6).px(9).h(22).items_center().rounded_full()
      .child(div().absolute().inset_0().rounded_full().bg(color).opacity(0.16))
      .child(this.dot(t, color, done))
      .child(div().text_size(11.5).font_medium().text_color(t.foreground).child(label));
  }

  dot(t, color, done = false) {
    return done ? div().size(7).flex_none().rounded_full().border_2().border_color(color) : div().size(7).flex_none().rounded_full().bg(color);
  }

  // Jira's category colour, with blocked and in-review statuses called out.
  statusColor(t, status, cat) {
    const n = (status ?? "").toLowerCase();
    if (/block|hold|impediment/.test(n)) return t.blocked;
    if (cat !== "done" && /review|testing|\bqa\b|verif/.test(n)) return t.working;
    return this.tone(t, cat);
  }

  // Text with the typed query picked out in the accent colour.
  hl(t, text, q, color) {
    const at = q ? text.toUpperCase().indexOf(q) : -1;
    if (at < 0) return div().flex_1().min_w(0).truncate().text_color(color).child(text);
    return h_flex().flex_1().min_w(0).overflow_hidden().text_color(color)
      .when(at > 0, (el) => el.child(div().flex_none().whitespace_nowrap().child(text.slice(0, at))))
      .child(div().flex_none().whitespace_nowrap().text_color(t.accent).font_semibold().child(text.slice(at, at + q.length)))
      .child(div().min_w(0).truncate().child(text.slice(at + q.length)));
  }

  tag(t, label) {
    return div().flex_none().px(7).h(20).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(t.muted).child(label);
  }

  // Each person keeps one colour, hashed from their name, so comment authors are told apart.
  avatar(t, name, size = 20) {
    const pal = [t.ansi4, t.ansi5, t.ansi2, t.ansi6, t.ansi3, t.ansi1].filter(Boolean);
    const color = name && pal.length ? pal[[...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % pal.length] : t.dim;
    return div().relative().size(size).flex_none().rounded_full().flex().items_center().justify_center()
      .child(div().absolute().inset_0().rounded_full().bg(name ? color : t.hover).opacity(name ? 0.22 : 1))
      .child(div().text_size(size * 0.42).font_semibold().text_color(color).child(name ? initials(name) : "–"));
  }

  keycap(t, k, label) {
    return h_flex().gap(5).items_center()
      .child(div().px(5).h(18).flex().items_center().rounded(4).border_1().border_color(t.border).bg(t.background).text_size(10.5).font_medium().text_color(t.muted).child(k))
      .child(div().text_size(11).text_color(t.dim).child(label));
  }

  // A quiet button: an icon and a word, filled only on hover. `primary` gets the accent.
  action(t, id, icon, label, onClick, { primary = false, tip } = {}) {
    const done = this.copied === id;
    // The theme's own primary-button pair (solid / solid_foreground); quiet ones sit on the raised surface.
    const bg = primary ? (t.solid ?? t.accent) : (t.raised ?? t.popover);
    const fg = primary ? (t.solid_foreground ?? t.accent_foreground) : t.foreground;
    let el = h_flex().id(id).flex_none().gap(6).px(11).h(30).items_center().rounded(7).cursor_pointer()
      .bg(bg).border_1().border_color(primary ? bg : (t.input ?? t.border))
      .hover((s) => primary ? s.opacity(0.88) : s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(svg(ICON(done ? "check" : icon)).size(13).text_color(primary ? fg : done ? t.done : t.muted))
      .child(div().text_size(12).font_medium().text_color(primary ? fg : done ? t.done : fg).child(done ? "Copied" : label));
    if (tip) el = el.tooltip(tip);
    return el;
  }

  field(t, label, value) {
    return v_flex().gap(4).min_w(0).flex_1()
      .child(div().text_size(10.5).font_medium().text_color(t.dim).child(label))
      .child(value);
  }

  person(t, name, empty) {
    return h_flex().gap(7).items_center().min_w(0)
      .child(this.avatar(t, name))
      .child(div().truncate().text_size(12.5).text_color(name ? t.foreground : t.dim).child(name ?? empty));
  }

  heading(t, label, count) {
    return h_flex().gap(6).items_center().pt(6)
      .child(div().text_size(11).font_semibold().text_color(t.dim).child(label.toUpperCase()))
      .when(count !== undefined, (el) => el.child(div().px(6).h(17).flex().items_center().rounded_full().bg(t.hover).text_size(10.5).text_color(t.muted).child(String(count))));
  }

  // One description or comment block, styled by kind.
  block(t, b, n, mono) {
    const quote = (el) => b.quote ? h_flex().gap(10).child(div().w(3).flex_none().rounded_full().bg(t.border)).child(el.flex_1().min_w(0)) : el;
    if (b.t === "h") return quote(div().pt(n ? 8 : 0).text_size(13).font_semibold().text_color(t.foreground).child(b.text));
    if (b.t === "p") return quote(div().text_size(12.5).line_height(1.55).text_color(b.dim ? t.dim : t.foreground).child(b.text));
    if (b.t === "li") return quote(h_flex().gap(8).pl(4 + 16 * (b.depth ?? 0)).items_start()
      .child(div().w(14).flex_none().text_size(12.5).text_color(t.dim).child(b.cont ? "" : b.n ? `${b.n}.` : "•"))
      .child(div().flex_1().min_w(0).text_size(12.5).line_height(1.55).text_color(t.foreground).child(b.text)));
    if (b.t === "code") return div().p(10).rounded(7).bg(t.background).border_1().border_color(t.border)
      .font_family(mono).text_size(11.5).line_height(1.5).text_color(t.foreground).child(b.text);
    if (b.t === "hr") return div().h(1).bg(t.border);
    if (b.t === "table") {
      const cols = Math.max(...b.rows.map((r) => r.cells.length));
      return v_flex().rounded(7).border_1().border_color(t.border).overflow_hidden().children(b.rows.map((r, ri) =>
        h_flex().items_start().bg(r.head ? t.hover : t.popover).when(ri > 0, (el) => el.border_t_1().border_color(t.border))
          .children(Array.from({ length: cols }, (_, ci) => div().flex_1().min_w(0).px(9).py(6)
            .when(ci > 0, (el) => el.border_l_1().border_color(t.border))
            .text_size(11.5).line_height(1.45).when(r.head, (el) => el.font_semibold()).text_color(r.head ? t.foreground : t.muted).child(r.cells[ci] ?? "")))));
    }
    return div().text_size(12.5).text_color(t.foreground).child(b.text ?? "");
  }

  reader(t, i) {
    const mono = settings().font_family ?? "JetBrains Mono";
    const today = new Date(new Date().toDateString());
    const overdue = i.due && new Date(i.due) < today && i.statusCategory !== "done";
    const blocks = i.blocks?.length ? i.blocks : (i.description ? [{ t: "p", text: i.description }] : []);
    const shown = this.longDesc ? blocks : blocks.slice(0, DESC_BLOCKS);
    return v_flex().gap(16)
      .child(div().text_size(18).font_semibold().line_height(1.3).text_color(t.foreground).child(i.summary))
      .child(this.fields(t, i, mono, overdue))
      .child(v_flex().gap(8)
        .child(this.heading(t, "Description"))
        .children(shown.length ? shown.map((b, n) => this.block(t, b, n, mono)) : [div().text_size(12.5).text_color(t.dim).child("No description.")])
        .when(blocks.length > DESC_BLOCKS, (el) => el.child(h_flex().id("b-more").gap(5).items_center().cursor_pointer().pt(2)
          .on_click((_e, cx) => { this.longDesc = !this.longDesc; cx.notify(); })
          .child(svg(ICON("chevron-left")).size(12).text_color(t.accent))
          .child(div().text_size(12).font_medium().text_color(t.accent).child(this.longDesc ? "Show less" : `Show ${blocks.length - DESC_BLOCKS} more`)))))
      .child(this.childSection(t, i, mono) ?? div())
      // Linked issues.
      .when(i.links.length > 0, (el) => el.child(v_flex().gap(6)
        .child(this.heading(t, "Linked issues", i.links.length))
        .child(v_flex().rounded(9).border_1().border_color(t.border).overflow_hidden().children(i.links.map((l, n) =>
          h_flex().id(`l-${l.key}-${n}`).gap(10).h(36).px(10).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
            .when(n > 0, (e) => e.border_t_1().border_color(t.border))
            .on_click((_e, cx) => this.read(l.key, cx, { push: true }))
            .child(this.typeTag(t, l.type))
            .child(div().flex_none().w(104).font_family(mono).text_size(11.5).text_color(t.accent).child(l.key))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(l.summary ?? ""))
            .child(h_flex().flex_none().gap(5).items_center()
              .child(this.dot(t, this.statusColor(t, l.status, l.statusCategory), l.statusCategory === "done"))
              .child(div().text_size(11).text_color(t.dim).child(l.status ?? "")))
            .child(div().flex_none().w(84).text_size(11).text_color(t.dim).truncate().child(l.relation)))))))
      // Comments.
      .child(v_flex().gap(12)
        .child(this.heading(t, i.commentTotal > i.comments.length ? `Comments, last ${i.comments.length}` : "Comments", i.commentTotal))
        .children(i.comments.length ? i.comments.map((c) => h_flex().gap(10).items_start()
          .child(this.avatar(t, c.author, 24))
          .child(v_flex().flex_1().min_w(0).gap(4)
            .child(h_flex().gap(8).items_baseline()
              .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(c.author ?? "Unknown"))
              .child(div().text_size(11).text_color(t.dim).child(ago(c.at))))
            .child(v_flex().gap(6).children((c.blocks?.length ? c.blocks : [{ t: "p", text: c.body }]).map((b, n) => this.block(t, b, n, mono))))))
          : [div().text_size(12.5).text_color(t.dim).child("No comments.")]));
  }

  // An epic's issues (or a story's subtasks): a done/total bar, then rows, in progress first.
  childSection(t, i, mono) {
    const got = store().children.get(i.key);
    const loading = this.kidsLoading?.has(i.key);
    if (!got?.issues.length) {
      if (!loading || !/epic/i.test(i.type ?? "")) return null;
      return v_flex().gap(6).child(this.heading(t, "Issues in this epic"))
        .child(v_flex().gap(8).p(10).rounded(9).border_1().border_color(t.border).children([0, 1, 2].map((n) => h_flex().gap(10).child(this.skel(t, 80, 10)).child(this.skel(t, 260 - n * 40, 10)))));
    }
    const kids = [...got.issues].sort((a, b) => (CAT_ORDER[a.statusCategory] ?? 1) - (CAT_ORDER[b.statusCategory] ?? 1));
    const done = kids.filter((k) => k.statusCategory === "done").length;
    const doing = kids.filter((k) => k.statusCategory === "indeterminate").length;
    const shown = this.longKids ? kids : kids.slice(0, CHILDREN_SHOWN);
    const label = /epic/i.test(i.type ?? "") ? "Issues in this epic" : "Child issues";
    return v_flex().gap(6)
      .child(h_flex().gap(10).items_center()
        .child(this.heading(t, label, got.more ? `${kids.length}+` : kids.length))
        .child(div().flex_1())
        .child(h_flex().pt(6).gap(8).items_center()
          .child(div().text_size(11).text_color(t.dim).child(`${done} of ${kids.length} done`))
          .child(h_flex().w(120).h(6).rounded_full().overflow_hidden().bg(t.hover)
            .child(div().h_full().w(120 * done / kids.length).bg(this.tone(t, "done")))
            .child(div().h_full().w(120 * doing / kids.length).bg(this.tone(t, "indeterminate"))))))
      .child(v_flex().rounded(9).border_1().border_color(t.border).overflow_hidden().children(shown.map((c, n) =>
        h_flex().id(`c-${c.key}`).gap(10).h(36).px(10).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .when(n > 0, (e) => e.border_t_1().border_color(t.border))
          .on_click((_e, cx) => this.read(c.key, cx, { push: true }))
          .child(this.typeTag(t, c.type))
          .child(div().flex_none().w(104).font_family(mono).text_size(11.5).text_color(t.accent).child(c.key))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(c.statusCategory === "done" ? t.muted : t.foreground).child(c.summary ?? ""))
          .child(h_flex().flex_none().gap(5).items_center()
            .child(this.dot(t, this.statusColor(t, c.status, c.statusCategory), c.statusCategory === "done"))
            .child(div().text_size(11).text_color(t.dim).child(c.status ?? "")))
          .child(h_flex().flex_none().w(24).justify_end().child(this.avatar(t, c.assignee, 20).tooltip(c.assignee ?? "Unassigned"))))))
      .when(kids.length > CHILDREN_SHOWN, (el) => el.child(h_flex().id("b-kids").gap(5).items_center().cursor_pointer().pt(2)
        .on_click((_e, cx) => { this.longKids = !this.longKids; cx.notify(); })
        .child(div().text_size(12).font_medium().text_color(t.accent).child(this.longKids ? "Show fewer" : `Show all ${kids.length}`))))
      .when(Boolean(got.more), (el) => el.child(div().text_size(11).text_color(t.dim).child("More in Jira: open the epic to see the rest.")));
  }

  // Pinned above the scroll: what the ticket is and what you can do with it. Only the body scrolls.
  header(t, i) {
    const mono = settings().font_family ?? "JetBrains Mono";
    const fetched = store().issues.get(i.key)?.at;
    const busy = this.refreshing === i.key;
    return v_flex().flex_none().gap(12).px(20).pt(14).pb(12).border_b_1().border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(this.typeBadge(t, i.type))
        .child(div().id("k-open").font_family(mono).text_size(12.5).font_semibold().text_color(t.foreground).cursor_pointer().hover((s) => s.text_color(t.accent))
          .tooltip("Open in Jira").on_click((_e, cx) => cx.open_url(i.url)).child(i.key))
        .when(Boolean(i.priority), (el) => el.child(this.priority(t, i.priority)))
        .child(div().flex_1())
        .child(this.pill(t, i.status ?? "Unknown", this.statusColor(t, i.status, i.statusCategory), i.statusCategory === "done")))
      .child(h_flex().gap(8).items_center()
        // One control for both copies.
        .child(h_flex().flex_none().h(28).items_center().rounded(7).border_1().border_color(t.input ?? t.border).bg(t.raised ?? t.popover).overflow_hidden()
          .child(h_flex().flex_none().h_full().px(9).gap(5).items_center().border_r_1().border_color(t.input ?? t.border)
            .child(svg(ICON("copy")).size(12).text_color(t.dim))
            .child(div().text_size(11.5).text_color(t.dim).child("Copy")))
          .child(this.seg(t, "b-key", "hash", "Key", i.key, "Copy the key"))
          .child(this.seg(t, "b-link", "link", "Link", i.url, "Copy the link", true)))
        .child(div().flex_1())
        .child(h_flex().id("b-refresh").gap(5).items_center().px(7).h(28).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip(`Refetch (⌘R).${i.updated ? ` Changed in Jira ${ago(i.updated)}.` : ""}`)
          .on_click((_e, cx) => this.read(i.key, cx, { force: true }))
          .child(busy ? svg(ICON("spinner")).size(12).text_color(t.dim).spin(900) : svg(ICON("refresh")).size(12).text_color(t.dim))
          .child(div().text_size(11).text_color(t.dim).child(busy ? "refreshing…" : fetched ? ago(new Date(fetched).toISOString()) : "refetch")))
        // The way out to Jira, tinted rather than solid so it doesn't shout.
        .child(h_flex().id("b-open").relative().flex_none().gap(7).pl(10).pr(5).h(28).items_center().rounded(7).cursor_pointer()
          .border_1().border_color(t.accent).hover((s) => s.opacity(0.85))
          .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(i.url); })
          .child(div().absolute().inset_0().rounded(7).bg(t.accent).opacity(0.14))
          .child(svg(ICON("external-link")).size(12).text_color(t.accent))
          .child(div().text_size(12).font_medium().text_color(t.accent).child("Open in Jira"))
          .child(div().px(5).h(18).flex().items_center().rounded(4).bg(t.accent).text_size(10.5).font_semibold().text_color(t.accent_foreground ?? t.popover).child("⌘↵"))));
  }

  // One segment of the copy control; shows a tick and "Copied" for a moment.
  seg(t, id, icon, label, text, tip, divider = false) {
    const done = this.copied === id;
    return h_flex().id(id).flex_none().h_full().px(9).gap(5).items_center().cursor_pointer()
      .when(divider, (el) => el.border_l_1().border_color(t.input ?? t.border))
      .hover((s) => s.bg(t.hover)).tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); this.copy(text, id, cx); })
      .child(svg(ICON(done ? "check" : icon)).size(12).text_color(done ? t.done : t.muted))
      .child(div().text_size(12).font_medium().text_color(done ? t.done : t.foreground).child(done ? "Copied" : label));
  }

  // Jira-style priority: chevrons up for high, equals for medium, chevron down for low.
  priority(t, p) {
    const n = p.toLowerCase();
    const [icon, color] = /highest|blocker|critical/.test(n) ? ["chevrons-up", t.ansi1]
      : /high|major/.test(n) ? ["chevron-up", t.ansi1]
      : /medium|normal/.test(n) ? ["equal", t.ansi3]
      : /lowest|trivial/.test(n) ? ["chevron-down", t.ansi4]
      : /low|minor/.test(n) ? ["chevron-down", t.ansi4] : ["equal", t.dim];
    return h_flex().flex_none().gap(4).items_center().tooltip(`${p} priority`)
      .child(svg(ICON(icon)).size(13).text_color(color ?? t.dim))
      .child(div().text_size(11.5).text_color(t.muted).child(p));
  }

  // Fields in a card. Assignee and reporter always; due, parent and tags only when set.
  fields(t, i, mono, overdue) {
    const tags = [...i.components, ...i.labels];
    const second = [
      i.parent && this.field(t, "Parent", h_flex().id("parent").gap(6).items_center().min_w(0).cursor_pointer()
        .on_click((_e, cx) => this.read(i.parent.key, cx, { push: true }))
        .child(this.typeIcon(t, i.parent.type, 15))
        .child(div().flex_none().font_family(mono).text_size(11.5).text_color(t.accent).child(i.parent.key))
        .child(div().truncate().text_size(12.5).text_color(t.foreground).hover((s) => s.underline()).child(i.parent.summary ?? ""))),
      tags.length > 0 && this.field(t, "Labels & components", h_flex().gap(4).flex_wrap().children(tags.map((l) => this.tag(t, l)))),
    ].filter(Boolean);
    return v_flex().gap(14).p(14).rounded(10).bg(t.raised ?? t.surface).border_1().border_color(t.border)
      .child(h_flex().gap(16)
        .child(this.field(t, "Assignee", this.person(t, i.assignee, "Unassigned")))
        .child(this.field(t, "Reporter", this.person(t, i.reporter, "Unknown")))
        .when(Boolean(i.due), (el) => el.child(this.field(t, "Due", h_flex().gap(6).items_center().h(20)
          .child(svg(ICON("clock")).size(13).text_color(overdue ? t.blocked : t.dim))
          .child(div().text_size(12.5).text_color(overdue ? t.blocked : t.foreground).child(`${i.due}${overdue ? "  overdue" : ""}`))))))
      .when(second.length > 0, (el) => el.child(h_flex().gap(16).items_start().children(second)));
  }

  // Shown until Jira Lens can reach Jira: what's wrong and the file that fixes it.
  setupCard(t) {
    const mono = settings().font_family ?? "JetBrains Mono";
    const code = (s) => div().p(10).rounded(7).bg(t.background).border_1().border_color(t.border).font_family(mono).text_size(11.5).line_height(1.5).text_color(t.foreground).child(s);
    return v_flex().gap(10).p(14).rounded(10).bg(t.raised ?? t.surface).border_1().border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().size(28).flex_none().rounded(7).flex().items_center().justify_center().bg(t.hover).child(svg(ICON("link")).size(14).text_color(t.muted)))
        .child(v_flex().gap(2).min_w(0)
          .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Connect Jira Lens to Jira"))
          .child(div().text_size(12).text_color(t.muted).child(this.setup))))
      .child(div().text_size(12).text_color(t.muted).child("1. Save your site and email in ~/.config/jira-lens/config.json:"))
      .child(code('{ "site": "https://your-team.atlassian.net", "email": "<your Jira email>" }'))
      .child(div().text_size(12).text_color(t.muted).child("2. Make an API token at id.atlassian.com (Security, API tokens) and give it to the app, either way:"))
      .child(code('launchctl setenv JIRA_LENS_TOKEN <token>\nsecurity add-generic-password -s jira-lens -a "<your Jira email>" -w <token>'))
      .child(div().text_size(11.5).text_color(t.dim).child("Then reopen Jira Lens. It only reads from Jira; it never changes anything there."));
  }

  // A placeholder bar that breathes while its text loads (native loop, no timer).
  skel(t, w, h = 10) {
    return div().w(w).h(h).flex_none().rounded(h / 2).bg(t.hover).loop("opacity", { from: 0.45, to: 1, period: 1100 });
  }

  // What the ticket will look like, drawn from the cached title while the full read is out.
  preview(t, key) {
    const d = store().titles.get(key);
    const mono = settings().font_family ?? "JetBrains Mono";
    return v_flex().gap(14)
      .child(v_flex().gap(8)
        .child(h_flex().gap(10).items_center()
          .child(d?.type ? this.typeBadge(t, d.type) : this.skel(t, 70, 22))
          .child(div().font_family(mono).text_size(12).font_medium().text_color(t.accent).child(key))
          .child(div().flex_1())
          .child(d?.status ? this.pill(t, d.status, this.statusColor(t, d.status, d.statusCategory), d.statusCategory === "done") : this.skel(t, 80, 22)))
        .child(d?.summary ? div().text_size(18).font_semibold().line_height(1.3).text_color(t.foreground).child(d.summary)
          : v_flex().gap(8).py(4).child(this.skel(t, 460, 14)).child(this.skel(t, 280, 14))))
      .child(h_flex().gap(6).children([110, 64, 64, 112].map((w) => this.skel(t, w, 28))))
      .child(v_flex().gap(12).p(14).rounded(10).bg(t.raised ?? t.surface).border_1().border_color(t.border)
        .child(h_flex().gap(16).children([0, 1, 2].map(() => v_flex().flex_1().gap(8).child(this.skel(t, 50, 8)).child(this.skel(t, 120, 12))))))
      .child(v_flex().gap(9).child(this.skel(t, 90, 8)).children([520, 600, 440, 560].map((w) => this.skel(t, w, 10))));
  }

  // The list in groups (branch, on screen, recent), or one "Matches" group while typing.
  groups() {
    const typing = Boolean(this.input.value().trim());
    const names = { branch: "From this branch", "on screen": "On screen", recent: "Recent here" };
    const out = [];
    this.visible().forEach((s, n) => {
      const title = typing ? "Matches" : names[s.why] ?? s.why;
      if (out.at(-1)?.title !== title) out.push({ title, rows: [] });
      out.at(-1).rows.push({ s, n });
    });
    return out;
  }

  // Exact height of the list, so the popup fits it with no dead space (popups size to content).
  listHeight() {
    const g = this.groups();
    if (!g.length) return 150;
    const rows = g.reduce((a, x) => a + x.rows.length, 0);
    return Math.min(600, 28 + g.length * 26 + (g.length - 1) * 10 + rows * 38);
  }

  suggestions(t) {
    const Q = this.input.value().trim().toUpperCase();
    const groups = this.groups();
    const total = groups.reduce((a, x) => a + x.rows.length, 0);
    this.at = Math.min(this.at, Math.max(0, total - 1));
    if (!total) return null;
    const mono = settings().font_family ?? "JetBrains Mono";
    return v_flex().gap(10).children(groups.map((g, gi) => v_flex()
      .child(h_flex().h(26).px(10).gap(6).items_center()
        .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(g.title.toUpperCase()))
        .when(gi === 0 && Boolean(this.discovering), (el) => el.child(svg(ICON("spinner")).size(10).text_color(t.dim).spin(900).tooltip("Rereading the screen"))))
      .children(g.rows.map(({ s, n }) => {
        const d = store().titles.get(s.key);
        const sel = n === this.at;
        return h_flex().id(`s-${s.key}`).relative().gap(10).h(38).pl(12).pr(10).items_center().rounded(8).cursor_pointer()
          .when(sel, (el) => el.bg(t.selected))
          .when(!sel, (el) => el.hover((st) => st.bg(t.hover)))
          .on_click((_e, cx) => { this.at = n; this.submit(cx, s.key); })
          // Accent bar on the selected row.
          .when(sel, (el) => el.child(div().absolute().left(0).top(9).w(3).h(20).rounded_full().bg(t.accent)))
          .child(d?.type ? this.typeIcon(t, d.type, 18) : div().size(18).flex_none().rounded(4).bg(t.hover))
          .child(div().flex_none().w(112).font_family(mono).text_size(11.5).font_medium().child(this.hl(t, s.key, Q, sel ? t.accent : t.muted)))
          .child(d || this.missing.has(s.key)
            ? (d ? this.hl(t, d.summary, Q, d.statusCategory === "done" && !sel ? t.muted : t.foreground) : div().flex_1().min_w(0).text_color(t.dim).child("Not found")).text_size(12.5)
            : h_flex().flex_1().min_w(0).child(this.skel(t, 180 + (n * 53) % 140, 10)))
          .when(Boolean(d?.status), (el) => el.child(h_flex().flex_none().gap(6).items_center()
            .child(this.dot(t, this.statusColor(t, d.status, d.statusCategory), d.statusCategory === "done"))
            .child(div().text_size(11).text_color(t.dim).child(d.status))))
          .when(sel, (el) => el.child(div().flex_none().ml(2).px(5).h(18).flex().items_center().rounded(4).border_1().border_color(t.border).text_size(10.5).text_color(t.muted).child("↵")));
      }))));
  }


  render() {
    const t = theme();
    const i = this.issue;
    const typing = Boolean(this.input.value().trim());
    const previewing = !i && Boolean(this.loading) && !typing;
    const sg = (!i && !previewing) || typing ? this.suggestions(t) : null;
    return v_flex().id("jira-lens").track_focus(this.handle).size_full().min_h(0).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key, mod = e.modifiers.platform;
        if (k === "escape") { this.back(cx); cx.stop_propagation(); return; }
        // ← (with nothing typed) and ⌘[ go back a step; unlike Esc they never close the popup.
        if (((k === "left" && !typing && !mod) || (k === "[" && mod)) && this.stack.length) { this.back(cx); cx.stop_propagation(); return; }
        if (k === "enter" && mod && i) { cx.open_url(i.url); cx.stop_propagation(); return; }
        // Enter on the list works wherever focus is (a click moves it off the field).
        if (k === "enter" && !mod && (!i || typing)) { this.submit(cx); cx.stop_propagation(); return; }
        if (k === "r" && mod && i) { this.read(i.key, cx, { force: true }); cx.stop_propagation(); return; }
        if (k === "down" || k === "up") this.moved = true;
        if (k === "down") this.at = Math.min(this.visible().length - 1, this.at + 1);
        else if (k === "up") this.at = Math.max(0, this.at - 1);
        else return;
        cx.stop_propagation(); cx.notify();
      })
      // Search bar.
      .child(h_flex().h(52).flex_none().px(16).gap(10).items_center().border_b_1().border_color(t.border)
        .when(this.stack.length > 0, (el) => el.child(div().id("jl-back").size(24).flex().items_center().justify_center().rounded(6).cursor_pointer()
          .hover((s) => s.bg(t.hover)).tooltip(this.stack.at(-1) === LIST ? "Back to the list" : `Back to ${this.stack.at(-1)}`).on_click((_e, cx) => this.back(cx))
          .child(svg(ICON("chevron-left")).size(15).text_color(t.muted))))
        .child(svg(ICON("search")).size(15).text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(13.5).text_color(t.foreground))
        .child(div().px(7).h(20).flex().items_center().rounded_full().bg(t.hover).text_size(10.5).text_color(t.dim).child("read-only")))
      .on_mouse_down("back", (_e, cx) => this.back(cx))
      // Pinned ticket header.
      .when(Boolean(i) && !typing, (el) => el.child(this.header(t, i)))
      // Body.
      .child(v_flex().id("jl-body").flex_1().min_h(0).h(i && !typing ? 508 : previewing ? 600 : Math.min(600, (this.setup ? 360 : 0) + this.listHeight() + (this.error ? 60 : 0))).overflow_y_scrollbar().track_scroll(this.scroll)
        .child(v_flex().px(i && !typing ? 20 : 10).py(i && !typing ? 18 : 14).gap(16)
          .when(Boolean(this.loading) && !previewing, (el) => el.child(h_flex().gap(8).items_center()
            .child(svg(ICON("spinner")).size(13).text_color(t.dim).spin(900))
            .child(div().text_size(12.5).text_color(t.dim).child(`Reading ${this.loading}…`))))
          .when(Boolean(this.setup), (el) => el.child(this.setupCard(t)))
          .when(Boolean(this.error) && !this.setup, (el) => el.child(h_flex().relative().gap(10).px(12).py(9).items_center().rounded(8).border_1().border_color(t.blocked)
            .child(div().absolute().inset_0().rounded(8).bg(t.blocked).opacity(0.1))
            .child(svg(ICON("x")).size(13).flex_none().text_color(t.blocked))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(this.error).tooltip(this.error))
            .when(Boolean(this.failedKey), (el) => el.child(this.action(t, "b-retry", "refresh", "Try again", (cx) => this.read(this.failedKey, cx, { push: true }))))))
          .when(Boolean(sg), (el) => el.child(sg))
          .when(Boolean(i) && !typing, (el) => el.child(this.reader(t, i)))
          .when(previewing, (el) => el.child(this.preview(t, this.loading)))
          .when(!i && !sg && !this.loading && Boolean(this.discovering), (el) => el.child(h_flex().gap(8).items_center().py(6)
            .child(svg(ICON("spinner")).size(13).text_color(t.dim).spin(900))
            .child(div().text_size(12.5).text_color(t.dim).child("Reading this terminal's screen…"))))
          .when(!i && !sg && !this.loading && !this.error && !this.discovering, (el) => el.child(v_flex().py(40).gap(6).items_center()
            .child(svg(ICON("search")).size(22).text_color(t.dim))
            .child(div().text_size(13).text_color(t.muted).child("No ticket for this terminal"))
            .child(div().text_size(12).text_color(t.dim).child("Type a key or paste a Jira link above."))))))
      // Footer: the keys.
      .child(h_flex().h(34).flex_none().px(16).gap(16).items_center().border_t_1().border_color(t.border).bg(t.chrome ?? t.popover)
        .child(this.keycap(t, "↵", "read"))
        .child(this.keycap(t, "↑↓", "choose"))
        .when(Boolean(i), (el) => el.child(this.keycap(t, "⌘↵", "open in Jira")).child(this.keycap(t, "⌘R", "refresh")))
        .child(div().flex_1())
        .when(this.stack.length > 0, (el) => el.child(this.keycap(t, "←", "back")))
        .child(this.keycap(t, "esc", this.stack.length ? "back" : "close")));
  }
}
