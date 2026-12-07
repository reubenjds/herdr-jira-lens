// Jira Lens's Jira client. Read-only: every request is a GET.
//
// Setup lives in ~/.config/jira-lens/config.json:
//   { "site": "https://your-team.atlassian.net", "email": "<your Jira email>" }
// Optional keys: "tokenEnv" (default JIRA_LENS_TOKEN) and "keychainService" (default jira-lens).
// The token is an Atlassian API token (id.atlassian.com > Security > API tokens). It comes from the
// environment variable named by tokenEnv, else from the macOS Keychain item named by keychainService
// (whose account is used as the email when config has none). The Herdr app only sees an environment
// variable that launchd has (`launchctl setenv JIRA_LENS_TOKEN …`), since it isn't started from a shell.
//
// Requests go through curl. The shell below looks the token up itself and hands it to curl on stdin
// (`--config -`), so it never shows in a process list or passes through this script.

import { exec, home, readTextFile } from "herdr";

const CONFIG = () => `${home()}/.config/jira-lens/config.json`;
const FIELDS = "summary,status,issuetype,priority,assignee,reporter,duedate,labels,parent,description,comment,issuelinks,created,updated,components";
const KEY = /^[A-Za-z][A-Za-z0-9]+-\d+$/;

const CURL = `
tok=$(printenv "$1")
if [ -z "$tok" ] && command -v security >/dev/null 2>&1; then tok=$(security find-generic-password -s "$2" -w 2>/dev/null); fi
email="$3"
if [ -z "$email" ] && command -v security >/dev/null 2>&1; then
  email=$(security find-generic-password -s "$2" 2>/dev/null | sed -n 's/.*"acct"<blob>="\\(.*\\)".*/\\1/p')
fi
[ -n "$tok" ] || { echo "no-token" >&2; exit 10; }
[ -n "$email" ] || { echo "no-email" >&2; exit 11; }
printf 'user = "%s:%s"\\n' "$email" "$tok" | curl -sS --max-time 20 --config - -H 'Accept: application/json' -w '\\n%{http_code}' "$4"
`;

export class JiraError extends Error {
  constructor(message, kind = "error") { super(message); this.kind = kind; }
}

let config = null;
// The config, read once it exists. A missing or broken file is a "setup" error the popup explains.
export async function loadConfig() {
  if (config) return config;
  let text = null;
  try { text = await readTextFile(CONFIG()); } catch {}
  if (!text) throw new JiraError(`There's no ${CONFIG().replace(home(), "~")} yet.`, "setup");
  let c;
  try { c = JSON.parse(text); } catch { throw new JiraError(`${CONFIG().replace(home(), "~")} isn't valid JSON.`, "setup"); }
  const site = String(c.site ?? "").trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^/\s]+$/.test(site)) throw new JiraError(`Set "site" in ${CONFIG().replace(home(), "~")} to your Jira address, e.g. https://your-team.atlassian.net.`, "setup");
  return (config = { site, email: c.email ?? "", tokenEnv: c.tokenEnv ?? "JIRA_LENS_TOKEN", keychainService: c.keychainService ?? "jira-lens" });
}

export const site = () => config?.site ?? null;

async function get(path) {
  const c = await loadConfig();
  const r = await exec("sh", ["-c", CURL, "sh", c.tokenEnv, c.keychainService, c.email, c.site + path], { timeout: 25000 });
  if (r.code === 10) throw new JiraError(`No Jira token. Set ${c.tokenEnv} for the Herdr app (launchctl setenv) or add the Keychain item "${c.keychainService}".`, "setup");
  if (r.code === 11) throw new JiraError(`No Jira email. Add "email" to ${CONFIG().replace(home(), "~")}.`, "setup");
  if (r.code !== 0) throw new JiraError(`Couldn't reach Jira: ${r.stderr.trim().split("\n").pop() || `curl exited ${r.code}`}`);
  const cut = r.stdout.lastIndexOf("\n");
  const status = Number(r.stdout.slice(cut + 1));
  const body = r.stdout.slice(0, cut);
  if (status === 401) throw new JiraError("Jira rejected the token (401). Check it's an API token for this email.", "auth");
  if (status === 403) throw new JiraError("Jira refused the request (403).", "auth");
  if (status === 404) throw new JiraError("Not found, or your account can't see it.", "missing");
  if (status < 200 || status >= 300) throw new JiraError(`Jira returned HTTP ${status}.`);
  try { return JSON.parse(body); } catch { throw new JiraError("Jira sent something that isn't JSON."); }
}

// ── Atlassian document format to the blocks the popup styles ──────────────────────────────────────

function text(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  const kids = node.content ?? [];
  const inner = kids.map(text).join("");
  switch (node.type) {
    case "text": return node.text ?? "";
    case "hardBreak": return "\n";
    case "mention": case "emoji": case "inlineCard": case "status": {
      const a = node.attrs ?? {};
      return a.text || a.url || a.shortName || "";
    }
    case "paragraph": case "heading": return inner + "\n";
    case "listItem": return "- " + inner.trim().replaceAll("\n", "\n  ") + "\n";
    case "codeBlock": return inner.trimEnd() + "\n";
    case "tableRow": return kids.map((k) => text(k).trim()).join(" | ") + "\n";
    default: return inner;
  }
}

const inline = (nodes) => (nodes ?? []).map(text).join("").replaceAll("\n", " ").trim();
const allStrong = (nodes) => {
  const texts = (nodes ?? []).filter((n) => n.type === "text" && (n.text ?? "").trim());
  return texts.length > 0 && texts.every((n) => (n.marks ?? []).some((m) => m.type === "strong"));
};

// h, p, li, code, table, hr; quoted blocks carry quote: true.
export function blocks(node, depth = 0, out = []) {
  for (const n of node?.content ?? []) {
    const kids = n.content ?? [];
    switch (n.type) {
      case "heading": out.push({ t: "h", text: inline(kids) }); break;
      case "paragraph": {
        const s = inline(kids);
        // A paragraph that's all bold reads as a heading.
        if (s) out.push({ t: allStrong(kids) && s.length < 90 ? "h" : "p", text: s });
        break;
      }
      case "bulletList": case "orderedList":
        kids.forEach((item, i) => {
          let first = true;
          for (const sub of item.content ?? []) {
            if (sub.type === "bulletList" || sub.type === "orderedList") { blocks({ content: [sub] }, depth + 1, out); continue; }
            const s = sub.type === "paragraph" ? inline(sub.content) : text(sub).trim();
            if (!s) continue;
            out.push({ t: "li", text: s, depth, n: n.type === "orderedList" && first ? i + 1 : null, cont: !first });
            first = false;
          }
        });
        break;
      case "codeBlock": out.push({ t: "code", text: text(n).trimEnd() }); break;
      case "table":
        out.push({ t: "table", rows: kids.map((r) => ({
          head: (r.content ?? []).some((c) => c.type === "tableHeader"),
          cells: (r.content ?? []).map((c) => text(c).trim().replaceAll("\n", " ")),
        })) });
        break;
      case "rule": out.push({ t: "hr" }); break;
      case "blockquote": case "panel":
        for (const b of blocks(n, depth, [])) out.push({ ...b, quote: true });
        break;
      case "expand": case "nestedExpand": case "layoutSection": case "layoutColumn": blocks(n, depth, out); break;
      case "mediaSingle": case "mediaGroup": out.push({ t: "p", text: "[attachment]", dim: true }); break;
      default: { const s = text(n).trim(); if (s) out.push({ t: "p", text: s }); }
    }
  }
  return out;
}

// ── The three reads ──────────────────────────────────────────────────────────────────────────────

const name = (u) => u?.displayName ?? null;
const brief = (i) => ({
  key: i.key,
  summary: i.fields?.summary ?? null,
  status: i.fields?.status?.name ?? null,
  statusCategory: i.fields?.status?.statusCategory?.key ?? null,
  type: i.fields?.issuetype?.name ?? null,
});

// One issue with everything the reader shows.
export async function issue(key) {
  if (!KEY.test(key)) throw new JiraError("That doesn't look like an issue key.");
  const d = await get(`/rest/api/3/issue/${encodeURIComponent(key.toUpperCase())}?fields=${FIELDS}`);
  const f = d.fields ?? {};
  const links = (f.issuelinks ?? []).flatMap((l) => {
    const other = l.outwardIssue ?? l.inwardIssue;
    return other ? [{ relation: l.outwardIssue ? l.type?.outward : l.type?.inward, ...brief(other) }] : [];
  });
  const comments = (f.comment?.comments ?? []).slice(-5).map((c) => ({
    author: name(c.author), at: c.created, body: text(c.body).trim(), blocks: blocks(c.body),
  }));
  return {
    ...brief(d),
    url: `${config.site}/browse/${d.key}`,
    priority: f.priority?.name ?? null,
    assignee: name(f.assignee),
    reporter: name(f.reporter),
    due: f.duedate ?? null,
    labels: f.labels ?? [],
    components: (f.components ?? []).map((c) => c.name),
    parent: f.parent ? { key: f.parent.key, summary: f.parent.fields?.summary ?? null, type: f.parent.fields?.issuetype?.name ?? null } : null,
    description: text(f.description).trim(),
    blocks: blocks(f.description),
    links,
    comments,
    commentTotal: f.comment?.total ?? 0,
    created: f.created ?? null,
    updated: f.updated ?? null,
  };
}

// Titles, statuses and types for many keys in one search. Keys Jira doesn't return are left out.
export async function summaries(keys) {
  const ks = [...new Set(keys.map((k) => k.toUpperCase()).filter((k) => KEY.test(k)))].sort();
  if (!ks.length) return [];
  const jql = encodeURIComponent(`key in (${ks.join(",")})`);
  try {
    const d = await get(`/rest/api/3/search/jql?jql=${jql}&fields=summary,status,issuetype&maxResults=${ks.length}`);
    return (d.issues ?? []).map(brief);
  } catch (e) {
    if (e.kind === "setup" || e.kind === "auth") throw e;
    return []; // a search Jira rejects (an unknown project, say) just means no titles
  }
}

// Issues whose parent is KEY: an epic's issues, a story's subtasks.
export async function children(key) {
  if (!KEY.test(key)) return { issues: [], more: false };
  const jql = encodeURIComponent(`parent = ${key.toUpperCase()} ORDER BY updated DESC`);
  const d = await get(`/rest/api/3/search/jql?jql=${jql}&fields=summary,status,issuetype,assignee&maxResults=100`);
  return { issues: (d.issues ?? []).map((i) => ({ ...brief(i), assignee: name(i.fields?.assignee) })), more: d.isLast === false };
}
