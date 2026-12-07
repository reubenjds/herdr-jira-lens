# Jira Lens

Press Cmd+J in any terminal and a popup lists the Jira tickets that belong to it: the key in the
pane's git branch, keys on that terminal's screen, and tickets you read there before. Pick one to
read it in place (status, fields, description, an epic's issues with progress, links, comments),
then Esc back to the list or out. It only reads from Jira and never changes anything there.

![Jira Lens](preview.png)

## What you see

A popup at the top of the window, 40px down, 720px wide, up to 80% of the window high, in the
theme's `popover` colour. Top to bottom:

- **Search bar**, 52px, bottom border. A ‹ back button (24px, only when there's somewhere to go
  back to), a search icon, the input ("Jump to a ticket: PROJ-123 or a Jira link") and a small
  "read-only" chip.
- **The list** (when no ticket is open, or while typing). Rows sit under small uppercase headings:
  FROM THIS BRANCH, ON SCREEN, RECENT HERE (one MATCHES group while typing). Each row is 38px,
  rounded 8px, no border: an 18px type icon, the key in the terminal font (muted; accent when
  selected), the title (muted when the ticket is done), then the status as a 7px dot and text.
  The selected row has the `selected` background, a 3×20px accent bar on its left edge and an
  ↵ keycap at the end. Typed text is picked out in accent, semibold, in keys and titles. A title
  that hasn't loaded is a pulsing placeholder bar. The popup's height fits the list exactly.
- **Ticket header** (when a ticket is open), pinned above the scroll. Row 1: a type badge (icon +
  name on a 13% tint of the type colour), the key in the text colour (accent on hover, click opens
  Jira), the priority (Jira-style icon plus name), and the status chip on the right. Row 2: a
  segmented "Copy | # Key | Link" control (28px, `input` border, `raised` fill), then on the
  right "↻ 1m ago" (when it was fetched) and an "Open in Jira" button with an accent outline,
  a 14% accent tint, an external-link icon and a ⌘↵ chip.
- **Ticket body**, 508px, scrolls: the title at 18px semibold; a fields card (`raised`, 10px
  radius) with Assignee, Reporter and Due (only when set) in one row, then Parent and Labels &
  components when set; DESCRIPTION; ISSUES IN THIS EPIC (or CHILD ISSUES) with a count, "3 of 6
  done" and a 120×6px bar (done green, in progress blue), then rows like the list's; LINKED ISSUES;
  COMMENTS (the last 5) with avatars.
- **Footer**, 34px, top border: keycaps for ↵ read, ↑↓ choose, ⌘↵ open in Jira and ⌘R refresh
  (with a ticket), ← back (when possible) and esc back/close on the right.

Type colours (theme ANSI): Epic magenta, Story green, Bug red, Task blue, Sub-task cyan, Change
yellow, support/request/incident cyan, others muted. Each badge has the type's initials (ST for
sub-task). Status colours follow Jira's category: done green with a hollow ring, in progress blue,
to do muted; any status containing block/hold is `blocked`, and review/testing/QA is `working`.
The status chip has a 16% tint of its colour and its label in the text colour. Avatars are
initials on a 22% tint of a colour hashed from the person's name (ANSI 1 to 6).

## How it behaves

- Opening: the first frame already has rows, built from cache: the branch key, the keys this
  terminal showed last time, and its recent tickets, with cached titles. Then it rereads the
  screen (`hc read <terminal> --lines 300`; a 10px spinner by the first heading while it does) and
  fetches missing titles in one search. The branch ticket is fetched in the background so Enter
  opens it instantly. It never opens a ticket on its own.
- Keys: ↑/↓ move the highlight, Enter reads the highlighted ticket (or a key or /browse/ link typed
  in the box), ⌘↵ opens the ticket in Jira, ⌘R refetches it, Esc goes back one step and closes
  from the list, ← (with nothing typed) and ⌘[ go back but never close. The mouse's back button goes
  back too. Enter works wherever focus is, since clicks move focus off the input.
- Clicking a list row, a linked issue, a child issue or the parent reads it; each read pushes the
  previous view (a ticket or the list) so Back returns to it.
- A cached ticket shows at once and refetches behind it when older than 60 s (titles: 5 min).
  An uncached ticket shows its cached title, type and status at once, with placeholder bars for
  the rest until it arrives.
- A failed read keeps you where you were, with a short red banner and "Try again".
- Copy buttons show a tick and "Copied" for 1.4 s.
- Without a config file, token or email (or with a token Jira rejects), a "Connect Jira Lens to
  Jira" card explains the two setup steps above the list.

## Built from

- `mods/jira-lens/mod.json`: `"place": "none"`, overlay `{ kind: "popup", at: "top", offset: 40,
  width: 720, height: 0.8 }`, and a palette entry. `keys.json` binds `cmd-j` to
  `mod.open:jira-lens` in both `global` and `terminal` (the terminal section wins while a
  terminal has focus).
- `main.js`: one `View`. Uses `focused()` and `panes()` (the pane's `branch`), `hc()` to read the
  screen, `theme()`, `settings().font_family` for keys, `props().overlay` with `closeOverlay`,
  `cx.write_to_clipboard`, `cx.open_url`, `InputState`/`Input`, `ScrollHandle`, `.loop("opacity")`
  for placeholders and `.spin(900)` for spinners (no animation timers).
- `jira.js`: the Jira client. Three GETs through `curl`: `/rest/api/3/issue/{key}`,
  `/rest/api/3/search/jql` with `key in (...)` for titles, and with `parent = KEY` for an epic's
  issues (up to 100). It converts Atlassian document format into blocks the popup styles:
  heading, paragraph (an all-bold short paragraph becomes a heading), list item with depth and
  number, code, table, rule, quote; media becomes "[attachment]".
- Setup: `~/.config/jira-lens/config.json` with `site` and `email`; optional `tokenEnv` (default
  `JIRA_LENS_TOKEN`) and `keychainService` (default `jira-lens`). The token is an Atlassian API
  token from that environment variable, else the macOS Keychain item (whose account is the email
  when the config has none).
- Cache in the mod's `localStorage`: `store` (25 tickets, 200 titles, 25 child lists, newest
  kept), `recentByTerminal` and `screenByTerminal` (12 recent keys and the last 6 screen keys per
  terminal, 40 terminals). The store also lives on `globalThis` under
  `Symbol.for("jira-lens.store.v1")` so reopening doesn't parse it again.
- Icons: 24px Lucide-style stroke SVGs in the mod folder (search, chevrons, check, clock, copy,
  hash, link, external-link, refresh, spinner, x, equal).
- It reaches the network (your Jira site, via curl), runs `sh`, `curl`, `security` (macOS) and
  `hc`, reads the focused terminal's screen and reads `~/.config/jira-lens/config.json`.

## Watch out

- `hc read` can take seconds on a terminal that hasn't been read lately (35 ms warm). Never wait
  for it before drawing; show remembered keys and swap them when it returns.
- Keep the token out of argv: the shell in `jira.js` looks it up itself and pipes
  `user = "email:token"` to `curl --config -`. Passing it as an argument shows it in `ps`.
- Popups size to their content, and a scroll area inside one needs a fixed height: the body is
  508px with a ticket and computed from the rows for the list. `flex_1()` there gives zero height.
- `.child(null)` throws; use `.when(cond, el => ...)`. `Input.new` has no `.appearance()`.
- A `globalThis` store made by an older version of the file lacks newer maps; fill them in on
  access (`children ??= new Map()`), or the popup fails to load after an edit.
- Colours: never append hex alpha to theme colours (`color + "24"`); tint with an absolute
  `inset_0()` layer at `.opacity()` instead.
- Screen keys are uppercase only, not inside paths, and skip lookalikes (UTF-8, SHA-256, CVE-…,
  RFC-…, TLS-1 and the like). Keys Jira doesn't return disappear from the list.
- The config is read once per load of the file; after editing it, reopen Herdr or save the mod.
  `launchctl setenv` only reaches the app after a restart.
- Jira Cloud only (REST API v3, `search/jql`). Keychain lookup is macOS only; elsewhere use the
  environment variable.

## Done when

- `herdr-app check` passes and `herdr-app status` shows no errors.
- With no config file, Cmd+J shows the "Connect Jira Lens to Jira" card.
- With a config and token, Cmd+J in a terminal whose branch is `PROJ-12-x` lists PROJ-12 first,
  highlighted, with its title; Enter shows the ticket with type, status, fields and description.
- A key printed in the terminal (e.g. `echo PROJ-7`) appears under ON SCREEN on the next open.
- Opening an epic shows its issues with "n of m done" and the bar; clicking one reads it, and Esc
  returns to the epic, then to the list, then closes.
- Copy, Key and Link put the key or URL on the clipboard; ⌘↵ opens the ticket in the browser.
- Reading a ticket in one terminal adds it to that terminal's RECENT HERE only.
