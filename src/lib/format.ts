export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

/** Clock time in the device's own timezone. Activity timestamps arrive as UTC. */
export function formatClockTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso.includes("T") ? iso.split("T")[1].slice(0, 8) : iso;
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatShortDate(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatCompactDate(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function extractBranchLabel(relativeUrl?: string | null, fullUrl?: string | null): string {
  const src = (relativeUrl || fullUrl || "").replace(/^(\^\/)/, "");
  if (!src) return "";
  const parts = src.split("/").filter(Boolean);
  const trunkIdx = parts.indexOf("trunk");
  if (trunkIdx !== -1) return "trunk";
  const branchesIdx = parts.indexOf("branches");
  if (branchesIdx !== -1 && parts[branchesIdx + 1]) {
    return `branches/${parts[branchesIdx + 1]}`;
  }
  const tagsIdx = parts.indexOf("tags");
  if (tagsIdx !== -1 && parts[tagsIdx + 1]) {
    return `tags/${parts[tagsIdx + 1]}`;
  }
  return parts[parts.length - 1] || src;
}

export function baseName(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function parentDir(relPath: string): string {
  const clean = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx === -1 ? "" : clean.slice(0, idx);
}

/**
 * Split a path or long filename into `[head, tail]` so CSS flexbox can apply
 * macOS-style middle ellipsis (`head…tail`) that preserves the trailing segment
 * or file extension when space is constrained.
 */
export function splitForMiddleEllipsis(
  text: string,
  mode: "path" | "filename" = "path"
): [string, string] {
  if (!text) return ["", ""];
  if (mode === "path") {
    const normalized = text.replace(/\\/g, "/");
    const lastSlash = normalized.lastIndexOf("/");
    if (lastSlash > 0 && lastSlash < normalized.length - 1) {
      const tail = normalized.slice(lastSlash);
      if (tail.length <= 32) {
        return [normalized.slice(0, lastSlash), tail];
      }
      const keep = 18;
      return [normalized.slice(0, normalized.length - keep), normalized.slice(-keep)];
    }
    if (normalized.length > 26) {
      const keep = 10;
      return [normalized.slice(0, normalized.length - keep), normalized.slice(-keep)];
    }
    return [normalized, ""];
  }

  // filename mode: keep extension + a few trailing chars intact when filename is long
  if (text.length <= 22) return [text, ""];
  const dotIdx = text.lastIndexOf(".");
  const extLen = dotIdx > 0 && dotIdx < text.length - 1 ? text.length - dotIdx : 0;
  const keep = extLen > 0 && extLen <= 10 ? Math.min(text.length - 6, extLen + 4) : 8;
  if (keep <= 0 || keep >= text.length - 4) return [text, ""];
  return [text.slice(0, text.length - keep), text.slice(-keep)];
}

export function makeBranchUrl(sourceUrl: string, kind: "branches" | "tags", name: string): string {
  const clean = sourceUrl.replace(/\/+$/, "");
  const safeName = name.trim().replace(/^\/+/, "") || "new-branch";
  const match = clean.match(/^(.*?)\/(trunk|branches\/[^/]+|tags\/[^/]+)(\/.*)?$/);
  if (match) {
    return `${match[1]}/${kind}/${safeName}`;
  }
  return `${clean}/${kind}/${safeName}`;
}

export function statusCodeChar(status: string): string {
  switch (status) {
    case "modified": return "M";
    case "added": return "A";
    case "deleted": return "D";
    case "missing": return "!";
    case "conflicted": return "C";
    case "unversioned": return "?";
    case "ignored": return "I";
    case "replaced": return "R";
    case "external": return "X";
    case "obstructed": return "~";
    case "incomplete": return "!";
    case "normal": return " ";
    default: return status ? status[0].toUpperCase() : " ";
  }
}

/** svn reports an item with only property changes as "normal"; show it as modified. */
export function shownStatus(itemStatus: string, propsStatus: string): string {
  return itemStatus === "normal" && propsStatus === "modified" ? "modified" : itemStatus;
}

export function statusCssClass(status: string): string {
  switch (status) {
    case "modified": return "st-modified";
    case "added": return "st-added";
    case "deleted":
    case "missing":
    case "incomplete": return "st-deleted";
    case "conflicted":
    case "obstructed": return "st-conflicted";
    case "replaced": return "st-replaced";
    case "incoming": return "st-incoming";
    case "unversioned":
    case "ignored":
    case "normal":
    default: return "st-unversioned";
  }
}

/** Folder name for a checkout: `.../app/trunk` and `.../app/branches/x` both give `app`. */
export function projectName(url: string): string {
  const parts = url.trim().replace(/^[a-z+]+:\/\/[^/]*/i, "").split("/").filter(Boolean);
  const layout = parts.findIndex((p) => ["trunk", "branches", "tags"].includes(p));
  const name = (layout > 0 ? parts[layout - 1] : parts[parts.length - 1]) ?? "";
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

export function joinPath(base: string, rel: string): string {
  const b = base.replace(/[\\/]+$/, "");
  const r = rel.replace(/^[\\/]+/, "");
  if (!r) return b;
  const sep = b.includes("\\") ? "\\" : "/";
  return `${b}${sep}${r.replace(/[\\/]/g, sep)}`;
}

export function isModifiedLike(itemStatus: string, propsStatus: string, treeConflicted: boolean): boolean {
  if (treeConflicted) return true;
  if (itemStatus === "external") return false;
  if (itemStatus !== "normal" && itemStatus !== "none" && itemStatus !== "ignored") return true;
  if (propsStatus !== "none" && propsStatus !== "normal") return true;
  return false;
}

export function isTrackedCommitableStatus(itemStatus: string, propsStatus: string): boolean {
  if (["modified", "added", "deleted", "replaced"].includes(itemStatus)) return true;
  if (propsStatus === "modified") return true;
  return false;
}

export function isCommitableStatus(itemStatus: string, propsStatus: string): boolean {
  if (isTrackedCommitableStatus(itemStatus, propsStatus)) return true;
  if (["unversioned", "missing"].includes(itemStatus)) return true;
  return false;
}
