import { fmt } from "../i18n";
import type { I18nDict } from "../i18n/zh";
import type { ShelfApplyResult, StatusEntry, UpdateResult } from "../types/svn";

type Summary = { message: string; kind: "success" | "info" | "warn" };

const previewPaths = (paths: string[]) =>
  paths.slice(0, 3).join(", ") + (paths.length > 3 ? " …" : "");

export function describeUpdate(dict: I18nDict, res: UpdateResult, switched: boolean): Summary {
  const t = dict.toast;
  const rev = res.revision ?? "?";
  const parts: string[] = [];
  if (switched) parts.push(fmt(t.switchedTo, { rev, count: res.changes.length }));
  else if (res.changes.length === 0) return { message: fmt(t.upToDate, { rev }), kind: "info" };
  else parts.push(fmt(t.updatedTo, { rev, count: res.changes.length }));
  if (res.conflicts > 0) parts.push(fmt(t.updateConflicts, { count: res.conflicts }));
  if (res.skipped > 0) {
    const skipped = res.changes.filter((c) => c.action === "skipped").map((c) => c.path);
    parts.push(fmt(t.updateSkipped, { count: res.skipped, paths: previewPaths(skipped) }));
  }
  return { message: parts.join(" "), kind: parts.length > 1 ? "warn" : "success" };
}

export function describeShelfApply(dict: I18nDict, res: ShelfApplyResult): Summary {
  if (res.conflicts.length === 0) return { message: dict.toast.shelfApplied, kind: "success" };
  return {
    message: fmt(dict.toast.shelfPartial, {
      count: res.conflicts.length,
      applied: res.applied.length,
      paths: previewPaths(res.conflicts.map((c) => c.path)),
    }),
    kind: "warn",
  };
}

const isIncoming = (s: StatusEntry) => Boolean(s.repoItemStatus && s.repoItemStatus !== "none");

/**
 * Remembers what "check for updates" found, because a local refresh only reports local state.
 * Forgotten once the working copy moves to another revision.
 */
export class RemoteState {
  private byWc = new Map<string, { revision: number; entries: StatusEntry[] }>();

  clear(wcPath: string) {
    this.byWc.delete(wcPath);
  }

  apply(wcPath: string, revision: number, entries: StatusEntry[], fromServer: boolean): StatusEntry[] {
    if (fromServer) {
      this.byWc.set(wcPath, { revision, entries: entries.filter(isIncoming) });
      return entries;
    }
    const known = this.byWc.get(wcPath);
    if (!known) return entries;
    if (known.revision !== revision) {
      this.byWc.delete(wcPath);
      return entries;
    }
    const remote = new Map(known.entries.map((e) => [e.relPath, e]));
    const merged = entries.map((local) => {
      const r = remote.get(local.relPath);
      if (!r) return local;
      remote.delete(local.relPath);
      // A newer local revision means this file has been updated or committed since.
      if (r.revision != null && local.revision != null && local.revision > r.revision) return local;
      return {
        ...local,
        repoItemStatus: r.repoItemStatus,
        repoPropsStatus: r.repoPropsStatus,
        repoRev: r.repoRev,
        repoAuthor: r.repoAuthor,
        repoLockOwner: r.repoLockOwner,
      };
    });
    for (const r of remote.values()) {
      const untouched = r.itemStatus === "none" || r.itemStatus === "normal";
      merged.push(untouched ? r : { ...r, itemStatus: "normal", propsStatus: "none" });
    }
    return merged;
  }
}
