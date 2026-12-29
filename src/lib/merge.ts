import { fmt } from "../i18n";
import type { I18nDict } from "../i18n/zh";
import type { LogEntry } from "../types/svn";
import { api } from "./tauri";
import { extractBranchLabel } from "./format";

/** Inclusive at both ends; `hi` is Infinity for HEAD. */
export interface RevisionSpan {
  lo: number;
  hi: number;
  undo: boolean;
}

/**
 * Reads `4-7, 9, 15-HEAD`, plus `-12` and `15-10` for undoing. Returns null when any part is
 * invalid. Must accept the same input as `parse_merge_ranges` in the backend.
 */
export function parseRevisionText(text: string): RevisionSpan[] | null {
  const spans: RevisionSpan[] = [];
  for (const raw of text.split(/[,;，；]/)) {
    const token = raw.replace(/\s+/g, "");
    if (!token) continue;
    const m = token.match(/^(-?)r?(\d+|head)(?:-r?(\d+|head))?$/i);
    if (!m) return null;
    const read = (v: string) => (/^head$/i.test(v) ? Infinity : Number(v));
    const a = read(m[2]);
    const b = m[3] ? read(m[3]) : a;
    const lo = Math.min(a, b);
    if (lo === Infinity || lo < 1) return null;
    spans.push({ lo, hi: Math.max(a, b), undo: a > b !== (m[1] === "-") });
  }
  return spans;
}

export function formatSpans(spans: Array<{ lo: number; hi: number }>): string {
  const sorted = [...spans].sort((a, b) => a.lo - b.lo);
  const joined: Array<{ lo: number; hi: number }> = [];
  for (const s of sorted) {
    const prev = joined[joined.length - 1];
    if (prev && s.lo <= prev.hi + 1) prev.hi = Math.max(prev.hi, s.hi);
    else joined.push({ lo: s.lo, hi: s.hi });
  }
  return joined
    .map(({ lo, hi }) => (lo === hi ? `${lo}` : `${lo}-${hi === Infinity ? "HEAD" : hi}`))
    .join(", ");
}

/**
 * Writes picked revisions as ranges. Two picks are joined when no other revision of the source
 * lies between them, because the numbers in the gap belong to other branches.
 */
export function compressRevisions(picked: Iterable<number>, known: Iterable<number>): string {
  const want = new Set(picked);
  const all = Array.from(new Set([...known, ...want])).sort((a, b) => a - b);
  const spans: Array<{ lo: number; hi: number }> = [];
  let open = false;
  for (const rev of all) {
    if (!want.has(rev)) {
      open = false;
    } else if (open) {
      spans[spans.length - 1].hi = rev;
    } else {
      spans.push({ lo: rev, hi: rev });
      open = true;
    }
  }
  return formatSpans(spans);
}

export function spansContain(spans: RevisionSpan[] | null, rev: number): boolean {
  return Boolean(spans?.some((s) => rev >= s.lo && rev <= s.hi));
}

export function safeDecode(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

/** Same location in the repository, ignoring percent-encoding, trailing slashes and a peg. */
export function sameUrl(a: string, b: string): boolean {
  const norm = (u: string) =>
    safeDecode(u.trim().replace(/@(\d+|HEAD)?$/i, ""))
      .replace(/\/+$/, "")
      .normalize("NFC");
  return norm(a) === norm(b);
}

export function isRepoUrl(value: string): boolean {
  return /^(https?|svn|svn\+[a-z0-9]+|file):\/\//i.test(value.trim());
}

export interface BranchLayout {
  /** Folder holding trunk, branches and tags */
  projectRoot: string;
  onTrunk: boolean;
  /** Path of the working copy inside its branch, e.g. "/app"; usually empty */
  suffix: string;
}

export function detectLayout(url: string, repoRoot: string): BranchLayout | null {
  const clean = url.trim().replace(/\/+$/, "");
  const root = repoRoot.trim().replace(/\/+$/, "");
  const inRepo = root && clean.startsWith(root) ? clean.slice(root.length) : null;
  if (inRepo === null) return null;
  const m = inRepo.match(/^(.*?)\/(trunk|(?:branches|tags)\/[^/]+)(\/.*)?$/);
  if (!m) return null;
  return { projectRoot: root + m[1], onTrunk: m[2] === "trunk", suffix: m[3] ?? "" };
}

export function joinUrl(base: string, name: string): string {
  return `${base.replace(/\/+$/, "")}/${encodeURIComponent(name)}`;
}

export function branchLabel(url: string, repoRoot: string): string {
  const root = repoRoot.replace(/\/+$/, "");
  const clean = url.trim().replace(/\/+$/, "");
  const rel = root && clean.startsWith(`${root}/`) ? clean.slice(root.length + 1) : clean;
  if (/(^|\/)(trunk|branches\/|tags\/)/.test(rel)) {
    return safeDecode(extractBranchLabel(rel));
  }
  return safeDecode(rel) || clean;
}

const RECENT_KEY = "anchorsvn.mergeSources";
const RECENT_LIMIT = 6;

function readRecent(): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

export function recentSources(repoRoot: string): string[] {
  const list = readRecent()[repoRoot];
  return Array.isArray(list) ? list.filter((u) => typeof u === "string") : [];
}

export function rememberSource(repoRoot: string, url: string): void {
  const clean = url.trim().replace(/\/+$/, "");
  const next = [clean, ...recentSources(repoRoot).filter((u) => !sameUrl(u, clean))];
  try {
    localStorage.setItem(
      RECENT_KEY,
      JSON.stringify({ ...readRecent(), [repoRoot]: next.slice(0, RECENT_LIMIT) })
    );
  } catch {
    // Storage can be unavailable or full; recent sources are only a convenience.
  }
}

/** Last used source, else trunk when working on a branch. Never the working copy itself. */
export function defaultMergeSource(currentUrl: string, repoRoot: string): string {
  const recent = recentSources(repoRoot).find((u) => !sameUrl(u, currentUrl));
  if (recent) return recent;
  const layout = detectLayout(currentUrl, repoRoot);
  return layout && !layout.onTrunk ? `${layout.projectRoot}/trunk${layout.suffix}` : "";
}

const MESSAGE_REV_LIMIT = 50;

export function buildMergeMessage(
  dict: I18nDict,
  opts: {
    source: string;
    target: string;
    revisions: number[];
    /** Used when the exact revisions are unknown */
    rangeText?: string;
    known: Iterable<number>;
    logs: LogEntry[];
    reverse: boolean;
    recordOnly: boolean;
  }
): string {
  const t = dict.modals.merge;
  const revs = [...opts.revisions].sort((a, b) => a - b);
  const range = (revs.length > 0 ? compressRevisions(revs, opts.known) : opts.rangeText ?? "")
    .replace(/\b(\d+)/g, "r$1");
  const template = opts.reverse
    ? t.messageReverse
    : opts.recordOnly
    ? t.messageRecordOnly
    : t.messageMerge;
  const title = fmt(template, { source: opts.source, target: opts.target });
  const head = range ? fmt(t.messageWithRevs, { title, revs: range }) : title;

  const byRev = new Map(opts.logs.map((l) => [l.revision, l]));
  const lines = revs
    .slice(0, MESSAGE_REV_LIMIT)
    .map((rev) => {
      const first = byRev.get(rev)?.message.trim().split("\n")[0].trim();
      return first ? `r${rev}: ${first}` : null;
    })
    .filter((l): l is string => l !== null);
  if (revs.length > MESSAGE_REV_LIMIT) {
    lines.push(fmt(t.messageMore, { count: revs.length - MESSAGE_REV_LIMIT }));
  }
  return lines.length > 0 ? `${head}\n\n${lines.join("\n")}` : head;
}

/** Whether the merge record on the working copy root is changed but not committed yet. */
export async function rootMergeinfoChanged(wcPath: string): Promise<boolean> {
  const diff = await api.diffWorking(wcPath, ["."], false);
  return diff.files.some((f) => f.rawMeta.some((l) => /^(Added|Modified|Deleted): svn:mergeinfo$/.test(l)));
}
