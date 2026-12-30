import type {
  LogEntry,
  PropertyItem,
  StatusEntry,
  WcDiskStats,
  WcInfo,
} from "../types/svn";

type StatusMode = "changed" | "all";

interface CachedStatusSlice {
  entries: StatusEntry[];
  updatedAt: number;
  dirty: boolean;
}

interface WcCacheRecord {
  info: WcInfo | null;
  infoUpdatedAt: number;
  infoDirty: boolean;
  status: Partial<Record<StatusMode, CachedStatusSlice>>;
  focusedRelPath: string | null;
  selectedRelPaths: string[];
  lastMetaSignature: string | null;
  watcherAttached: boolean;
}

export interface WcSnapshot {
  info: WcInfo | null;
  entries: StatusEntry[];
  updatedAt: number;
  dirty: boolean;
  focusedRelPath: string | null;
  selectedRelPaths: string[];
  watcherAttached: boolean;
}

export interface LogCacheEntry {
  entries: LogEntry[];
  limit: number;
  updatedAt: number;
  dirty: boolean;
  wcPath?: string | null;
}

export interface PropsCacheEntry {
  items: PropertyItem[];
  updatedAt: number;
  dirty: boolean;
}

export interface DiskStatsCacheEntry {
  stats: WcDiskStats;
  revision?: number | null;
  wcFormat?: number | null;
  storePristine?: boolean | null;
  updatedAt: number;
  dirty: boolean;
}

const wcStore = new Map<string, WcCacheRecord>();
const logStore = new Map<string, LogCacheEntry>();
const propsStore = new Map<string, PropsCacheEntry>();
const diskStatsStore = new Map<string, DiskStatsCacheEntry>();
let logEpoch = 0;

const MAX_LOG_CACHE_ENTRIES = 24;
const MAX_PROPS_CACHE_ENTRIES = 48;

function modeKey(includeAll: boolean): StatusMode {
  return includeAll ? "all" : "changed";
}

function getOrCreateWc(wcPath: string): WcCacheRecord {
  let rec = wcStore.get(wcPath);
  if (!rec) {
    rec = {
      info: null,
      infoUpdatedAt: 0,
      infoDirty: true,
      status: {},
      focusedRelPath: null,
      selectedRelPaths: [],
      lastMetaSignature: null,
      watcherAttached: false,
    };
    wcStore.set(wcPath, rec);
  }
  return rec;
}

function metaSignature(info: WcInfo): string {
  return `${info.url}|${info.wcFormat ?? ""}|${info.storePristine ?? ""}`;
}

function trimMap<T>(map: Map<string, T>, maxSize: number) {
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

export const wcCache = {
  getWcSnapshot(wcPath: string, includeAll: boolean): WcSnapshot | null {
    const rec = wcStore.get(wcPath);
    if (!rec) return null;
    const slice = rec.status[modeKey(includeAll)];
    if (!slice) return null;
    return {
      info: rec.info,
      entries: slice.entries,
      updatedAt: slice.updatedAt,
      dirty: slice.dirty || rec.infoDirty,
      focusedRelPath: rec.focusedRelPath,
      selectedRelPaths: rec.selectedRelPaths,
      watcherAttached: rec.watcherAttached,
    };
  },

  getWcInfo(wcPath: string): WcInfo | null {
    return wcStore.get(wcPath)?.info ?? null;
  },

  setWcData(
    wcPath: string,
    info: WcInfo,
    entries: StatusEntry[],
    includeAll: boolean
  ): void {
    const rec = getOrCreateWc(wcPath);
    const now = Date.now();
    rec.info = info;
    rec.infoUpdatedAt = now;
    rec.infoDirty = false;
    rec.status[modeKey(includeAll)] = {
      entries,
      updatedAt: now,
      dirty: false,
    };
  },

  markWatcherAttached(wcPath: string): void {
    const rec = getOrCreateWc(wcPath);
    rec.watcherAttached = true;
  },

  saveWcUiSelection(
    wcPath: string,
    focusedRelPath: string | null,
    selectedRelPaths: string[]
  ): void {
    const rec = wcStore.get(wcPath);
    if (!rec) return;
    rec.focusedRelPath = focusedRelPath;
    rec.selectedRelPaths = selectedRelPaths;
  },

  shouldUpsertWcMeta(wcPath: string, info: WcInfo): boolean {
    const rec = wcStore.get(wcPath);
    const sig = metaSignature(info);
    return !rec || rec.lastMetaSignature !== sig;
  },

  markWcMetaUpserted(wcPath: string, info: WcInfo): void {
    const rec = getOrCreateWc(wcPath);
    rec.lastMetaSignature = metaSignature(info);
  },

  markWcDirty(
    wcPath: string,
    opts?: {
      includeLog?: boolean;
      includeProps?: boolean;
      includeDiskStats?: boolean;
    }
  ): void {
    const rec = wcStore.get(wcPath);
    if (rec) {
      rec.infoDirty = true;
      if (rec.status.changed) rec.status.changed.dirty = true;
      if (rec.status.all) rec.status.all.dirty = true;
    }

    if (opts?.includeLog) {
      logEpoch += 1;
      const wcUrl = rec?.info?.url?.replace(/\/+$/, "");
      for (const [key, entry] of logStore.entries()) {
        if (
          entry.wcPath === wcPath ||
          key.startsWith(`${wcPath}||`) ||
          key.startsWith(`${wcPath}/`) ||
          key.startsWith(`${wcPath}\\`) ||
          (wcUrl && key.startsWith(wcUrl))
        ) {
          entry.dirty = true;
        }
      }
    }

    if (opts?.includeProps) {
      for (const [key, entry] of propsStore.entries()) {
        if (key.startsWith(`${wcPath}||`)) {
          entry.dirty = true;
        }
      }
    }

    if (opts?.includeDiskStats) {
      const ds = diskStatsStore.get(wcPath);
      if (ds) ds.dirty = true;
    }
  },

  purgeWc(wcPath: string): void {
    const rec = wcStore.get(wcPath);
    const wcUrl = rec?.info?.url?.replace(/\/+$/, "");
    wcStore.delete(wcPath);
    diskStatsStore.delete(wcPath);

    for (const [key, entry] of logStore.entries()) {
      if (
        entry.wcPath === wcPath ||
        key.startsWith(`${wcPath}||`) ||
        key.startsWith(`${wcPath}/`) ||
        key.startsWith(`${wcPath}\\`) ||
        (wcUrl && key.startsWith(wcUrl))
      ) {
        logStore.delete(key);
      }
    }

    for (const key of propsStore.keys()) {
      if (key.startsWith(`${wcPath}||`)) {
        propsStore.delete(key);
      }
    }
  },

  // Log cache
  getLogEpoch(): number {
    return logEpoch;
  },

  buildLogKey(
    target: string,
    stopOnCopy: boolean,
    mergeHistory: boolean,
    search: string
  ): string {
    return `${target}||${stopOnCopy ? "1" : "0"}||${mergeHistory ? "1" : "0"}||${search.trim()}`;
  },

  getLogCache(key: string): LogCacheEntry | null {
    return logStore.get(key) ?? null;
  },

  setLogCache(
    key: string,
    entries: LogEntry[],
    limit: number,
    wcPath?: string | null
  ): void {
    logStore.delete(key);
    logStore.set(key, {
      entries,
      limit,
      updatedAt: Date.now(),
      dirty: false,
      wcPath: wcPath ?? null,
    });
    trimMap(logStore, MAX_LOG_CACHE_ENTRIES);
  },

  // Properties cache
  buildPropsKey(wcPath: string, relPath: string, recursive: boolean): string {
    return `${wcPath}||${relPath.trim()}||${recursive ? "1" : "0"}`;
  },

  getPropsCache(wcPath: string, relPath: string, recursive: boolean): PropsCacheEntry | null {
    return propsStore.get(this.buildPropsKey(wcPath, relPath, recursive)) ?? null;
  },

  setPropsCache(
    wcPath: string,
    relPath: string,
    recursive: boolean,
    items: PropertyItem[]
  ): void {
    const key = this.buildPropsKey(wcPath, relPath, recursive);
    propsStore.delete(key);
    propsStore.set(key, {
      items,
      updatedAt: Date.now(),
      dirty: false,
    });
    trimMap(propsStore, MAX_PROPS_CACHE_ENTRIES);
  },

  // Disk stats cache
  getDiskStatsCache(
    wcPath: string,
    revision?: number | null,
    wcFormat?: number | null,
    storePristine?: boolean | null
  ): DiskStatsCacheEntry | null {
    const entry = diskStatsStore.get(wcPath);
    if (!entry) return null;
    if (
      revision != null &&
      entry.revision != null &&
      entry.revision !== revision
    ) {
      return { ...entry, dirty: true };
    }
    if (
      wcFormat != null &&
      entry.wcFormat != null &&
      entry.wcFormat !== wcFormat
    ) {
      return { ...entry, dirty: true };
    }
    if (
      storePristine !== undefined &&
      entry.storePristine !== undefined &&
      entry.storePristine !== storePristine
    ) {
      return { ...entry, dirty: true };
    }
    return entry;
  },

  setDiskStatsCache(
    wcPath: string,
    stats: WcDiskStats,
    revision?: number | null,
    wcFormat?: number | null,
    storePristine?: boolean | null
  ): void {
    diskStatsStore.set(wcPath, {
      stats,
      revision: revision ?? null,
      wcFormat: wcFormat ?? null,
      storePristine: storePristine ?? null,
      updatedAt: Date.now(),
      dirty: false,
    });
  },
};
