import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Archive,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileDiff,
  FolderInput,
  FolderOpen,
  Folders,
  GitBranch,
  GitCompare,
  History,
  Info,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Tag,
  Terminal,
  Trash2,
  Unlock,
  X,
  XCircle,
} from "lucide-react";

import { fmt, getDict } from "./i18n";
import { baseName, formatBytes, isCommitableStatus, isModifiedLike, isTrackedCommitableStatus, joinPath, parentDir } from "./lib/format";
import {
  api,
  formatErrorMessage,
  parseStructuredError,
  registerAuthPromptHandler,
  type AuthPromptRequest,
} from "./lib/tauri";
import { describeShelfApply, describeUpdate, RemoteState } from "./lib/results";
import { loadCommitDraft, saveCommitDraft } from "./lib/commitDraft";
import { wcCache } from "./lib/wcCache";
import { isRepoUrl, rootMergeinfoChanged, sameUrl } from "./lib/merge";
import {
  confirmDialog,
  promptDialog,
  registerDialogHandler,
  type DialogRequest,
  type DialogResult,
} from "./lib/dialog";
import type {
  ActiveTab,
  ActivityEvent,
  AppConfig,
  AppSettings,
  AuthOptions,
  BookmarkGroup,
  CheckoutOptions,
  CleanupOptions,
  DiffResult,
  ImageDiffData,
  LogPath,
  MergeOptions,
  MergeResult,
  RepoBookmark,
  StatusEntry,
  UpdateResult,
  SvnVersionInfo,
  WcInfo,
  WorkingCopyBookmark,
} from "./types/svn";

import { Titlebar } from "./components/Titlebar";
import { Sidebar, groupDotColor } from "./components/Sidebar";
import { WelcomeView } from "./components/WelcomeView";
import { StatusView } from "./components/StatusView";
import { LogView } from "./components/LogView";
import { BlameView } from "./components/BlameView";
import { RepoBrowser } from "./components/RepoBrowser";
import { PropertiesView } from "./components/PropertiesView";
import { ShelvesView } from "./components/ShelvesView";
import { WcInfoView } from "./components/WcInfoView";
import { openDiffSideInExternalApp } from "./lib/openDiffFile";
import type { DiffSideOpenConfig } from "./components/DiffViewer";
import { ActivityDrawer } from "./components/ActivityDrawer";
import { ContextMenu, type ContextMenuItem } from "./components/ContextMenu";
import { GlobalProgressOverlay } from "./components/LoadingUI";

import { AddRepoModal } from "./components/modals/AddRepoModal";
import { CheckoutModal } from "./components/modals/CheckoutModal";
import { CommitModal } from "./components/modals/CommitModal";
import { BranchTagModal } from "./components/modals/BranchTagModal";
import { MergeModal } from "./components/modals/MergeModal";
import { SwitchRelocateModal } from "./components/modals/SwitchRelocateModal";
import { CleanupUpgradeModal } from "./components/modals/CleanupUpgradeModal";
import { ConflictModal } from "./components/modals/ConflictModal";
import { ConflictResolverModal } from "./components/modals/ConflictResolverModal";
import { AuthModal } from "./components/modals/AuthModal";
import { DialogModal } from "./components/modals/DialogModal";
import { PatchExportModal } from "./components/modals/PatchExportModal";
import { SettingsModal } from "./components/modals/SettingsModal";
import { CompareRevisionModal } from "./components/modals/CompareRevisionModal";
import { RevisionCompareModal } from "./components/modals/RevisionCompareModal";

interface Toast {
  id: string;
  message: string;
  kind: "success" | "error" | "info" | "warn";
  action?: ToastAction;
}

interface ToastAction {
  label: string;
  run: () => void;
}

type ModalState =
  | null
  | { type: "addRepo" }
  | { type: "checkout"; initialUrl?: string }
  | { type: "commit" }
  | { type: "branchTag"; sourceUrl: string; revision?: string }
  | { type: "merge"; sourceUrl?: string; initialRevRange?: string; reverse?: boolean }
  | { type: "switch" }
  | { type: "relocate" }
  | { type: "cleanup"; tab: "cleanup" | "upgrade" }
  | { type: "conflict"; paths: string[] }
  | { type: "conflictResolver"; paths: string[]; returnToMerge?: boolean }
  | { type: "create-patch" }
  | { type: "apply-patch" }
  | { type: "export"; source?: string; revision?: string }
  | {
      type: "compareRevision";
      wcPath: string;
      relPath: string;
      repoTargetUrl?: string | null;
      initialRevision?: string | null;
      initialRightRevision?: string | null;
    }
  | {
      type: "revisionCompare";
      target: string;
      wcPath?: string | null;
      scopeLabel: string;
      initialLeftRev?: string | null;
      initialRightRev?: string | null;
    }
  | { type: "settings" };

interface PendingAuthModal {
  id: number;
  req: AuthPromptRequest;
  resolve: (auth: AuthOptions | null) => void;
}

interface PendingDialogModal {
  id: number;
  req: DialogRequest;
  resolve: (result: DialogResult) => void;
}

export default function App() {
  const [platform, setPlatform] = useState("macos");
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [svnVersion, setSvnVersion] = useState<SvnVersionInfo | null>(null);

  const [activeWcPath, setActiveWcPath] = useState<string | null>(null);
  const [activeWcInfoEntry, setActiveWcInfoEntry] = useState<{ wcPath: string; info: WcInfo } | null>(null);
  const [activeRepoUrl, setActiveRepoUrl] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>("status");

  const [statusEntries, setStatusEntries] = useState<StatusEntry[]>([]);
  const [statusLoading, setStatusLoading] = useState(false);
  const [hasCachedStatus, setHasCachedStatus] = useState(false);
  const [includeAllFiles, setIncludeAllFiles] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [focusedEntry, setFocusedEntry] = useState<StatusEntry | null>(null);
  const [wcChangeCounts, setWcChangeCounts] = useState<Record<string, { modified: number; conflicted: number }>>({});

  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [imageDiff, setImageDiff] = useState<ImageDiffData | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [ignoreWs, setIgnoreWs] = useState(false);
  const [showFullFile, setShowFullFile] = useState(false);

  const [logTarget, setLogTarget] = useState<string>("");
  const [logHighlightRev, setLogHighlightRev] = useState<number | null>(null);
  const [blameTarget, setBlameTarget] = useState<string>("");
  const [propsTarget, setPropsTarget] = useState<string>("");

  const [activeOps, setActiveOps] = useState<
    Array<{
      id: number;
      kind: string;
      label: string;
      wcPath?: string | null;
      wcName?: string | null;
      blocking: boolean;
      background?: boolean;
      taskId?: string;
      startedAt: number;
    }>
  >([]);
  const [latestActivityLine, setLatestActivityLine] = useState<string | null>(null);
  const [activityOpen, setActivityOpen] = useState(() => localStorage.getItem("anchor.activityOpen") === "1");
  const [activityHeight, setActivityHeight] = useState(210);
  const [activityEvents, setActivityEvents] = useState<ActivityEvent[]>([]);
  const [activeTasks, setActiveTasks] = useState<Set<string>>(new Set());
  const [sidebarWidth, setSidebarWidth] = useState(248);
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem("anchor.sidebarOpen") !== "0");

  const [modal, setModal] = useState<ModalState>(null);
  /** Suggested commit message for a merge that is not committed yet, by working copy */
  const [mergeMessages, setMergeMessages] = useState<Record<string, string>>({});
  const [authModal, setAuthModal] = useState<PendingAuthModal | null>(null);
  const [dialogModal, setDialogModal] = useState<PendingDialogModal | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const remoteStateRef = useRef(new RemoteState());
  const overlaySeqRef = useRef(0);
  const opSeqRef = useRef(0);
  const diffReqIdRef = useRef(0);
  const configRef = useRef<AppConfig | null>(null);
  const activeWcPathRef = useRef<string | null>(null);
  const prevWcPathRef = useRef<string | null>(null);
  const focusedEntryRef = useRef<StatusEntry | null>(null);
  const selectedPathsRef = useRef<Set<string>>(new Set());
  const activeOpsRef = useRef(activeOps);
  const refreshSeqRef = useRef(0);
  const inFlightRefreshRef = useRef<{ seq: number; wcPath: string; taskIds: string[] } | null>(null);
  const fsDebounceTimerRef = useRef<number | null>(null);

  configRef.current = config;
  activeWcPathRef.current = activeWcPath;
  focusedEntryRef.current = focusedEntry;
  selectedPathsRef.current = selectedPaths;
  activeOpsRef.current = activeOps;

  // Strictly bind activeWcInfo to activeWcPath so stale WC A info can never render under WC B
  const activeWcInfo =
    activeWcInfoEntry && activeWcPath && activeWcInfoEntry.wcPath === activeWcPath
      ? activeWcInfoEntry.info
      : null;

  const setActiveWcInfo = useCallback((info: WcInfo | null, ownerWcPath?: string | null) => {
    if (!info) {
      setActiveWcInfoEntry(null);
      return;
    }
    const owner = ownerWcPath ?? activeWcPathRef.current;
    if (!owner) {
      setActiveWcInfoEntry(null);
      return;
    }
    setActiveWcInfoEntry({ wcPath: owner, info });
  }, []);

  const dropStaleMergeMessage = useCallback((wcPath: string, statuses: StatusEntry[]) => {
    const pending = statuses.some(
      (s) => s.itemStatus !== "unversioned" && isModifiedLike(s.itemStatus, s.propsStatus, s.treeConflicted)
    );
    if (pending) return;
    setMergeMessages((prev) => {
      if (!(wcPath in prev)) return prev;
      const { [wcPath]: _dropped, ...rest } = prev;
      return rest;
    });
  }, []);

  const getWcDisplayName = useCallback((wcPath: string): string => {
    const bm = configRef.current?.workingCopies.find((w) => w.path === wcPath);
    return bm?.label?.trim() || bm?.name || baseName(wcPath);
  }, []);

  // Active WC busy only checks ops belonging to the active WC or global workspace-wide ops (no wcPath)
  const busy = useMemo(
    () => activeOps.some((op) => !op.background && (!op.wcPath || op.wcPath === activeWcPath)),
    [activeOps, activeWcPath]
  );

  // Titlebar/ActivityDrawer primary op: prefer non-background op on active WC, then any non-background op on another WC, then background op
  const primaryOp = useMemo(() => {
    for (let i = activeOps.length - 1; i >= 0; i -= 1) {
      const op = activeOps[i];
      if (!op.background && (!op.wcPath || op.wcPath === activeWcPath)) return op;
    }
    for (let i = activeOps.length - 1; i >= 0; i -= 1) {
      if (!activeOps[i].background) return activeOps[i];
    }
    return activeOps.length > 0 ? activeOps[activeOps.length - 1] : null;
  }, [activeOps, activeWcPath]);

  // Blocking overlay split: scoped to active WC vs truly global (no wcPath)
  const scopedBlockingOp = useMemo(() => {
    if (!activeWcPath) return null;
    for (let i = activeOps.length - 1; i >= 0; i -= 1) {
      const op = activeOps[i];
      if (op.blocking && op.wcPath && op.wcPath === activeWcPath) return op;
    }
    return null;
  }, [activeOps, activeWcPath]);

  const globalBlockingOp = useMemo(() => {
    for (let i = activeOps.length - 1; i >= 0; i -= 1) {
      const op = activeOps[i];
      if (op.blocking && !op.wcPath) return op;
    }
    return null;
  }, [activeOps]);

  const primaryBlockingOp = globalBlockingOp ?? scopedBlockingOp;

  const runTrackedOp = useCallback(
    async <T,>(
      opts: {
        kind: string;
        label: string;
        wcPath?: string | null;
        blocking?: boolean;
        background?: boolean;
        taskId?: string;
      },
      fn: () => Promise<T>
    ): Promise<T> => {
      opSeqRef.current += 1;
      const id = opSeqRef.current;
      const wcName = opts.wcPath ? getWcDisplayName(opts.wcPath) : null;
      const op = {
        id,
        kind: opts.kind,
        label: opts.label,
        wcPath: opts.wcPath ?? null,
        wcName,
        blocking: Boolean(opts.blocking),
        background: Boolean(opts.background),
        taskId: opts.taskId,
        startedAt: Date.now(),
      };
      if (!opts.background) {
        setLatestActivityLine(null);
      }
      setActiveOps((prev) => [...prev, op]);
      try {
        return await fn();
      } finally {
        setActiveOps((prev) => prev.filter((item) => item.id !== id));
      }
    },
    [getWcDisplayName]
  );

  const lang = config?.settings.language ?? "zh";
  const theme = config?.settings.theme ?? "system";
  const dict = useMemo(() => getDict(lang), [lang]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const notify = useCallback(
    (message: string, kind: Toast["kind"] = "info", action?: ToastAction) => {
      const id = crypto.randomUUID();
      setToasts((prev) => [
        ...prev.filter((t) => t.kind !== "error" || t.message !== message).slice(-4),
        { id, message, kind, action },
      ]);
      // Problems stay until the user has read them.
      const sticky = kind === "error" || (kind === "warn" && action);
      if (!sticky) setTimeout(() => dismissToast(id), action ? 12000 : kind === "warn" ? 8000 : 3600);
    },
    [dismissToast]
  );

  const notifyForWc = useCallback(
    (
      wcPath: string | null | undefined,
      message: string,
      kind: Toast["kind"] = "info",
      action?: ToastAction
    ) => {
      if (wcPath && activeWcPathRef.current !== wcPath) {
        notify(`[${getWcDisplayName(wcPath)}] ${message}`, kind, action);
      } else {
        notify(message, kind, action);
      }
    },
    [getWcDisplayName, notify]
  );

  // Register global auth & dialog handlers so every SVN call and view works seamlessly on WKWebView
  useEffect(() => {
    registerAuthPromptHandler(
      (req) =>
        new Promise<AuthOptions | null>((resolve) => {
          overlaySeqRef.current += 1;
          setAuthModal({ id: overlaySeqRef.current, req, resolve });
        })
    );
    registerDialogHandler(
      (req) =>
        new Promise<DialogResult>((resolve) => {
          overlaySeqRef.current += 1;
          setDialogModal({ id: overlaySeqRef.current, req, resolve });
        })
    );
    return () => {
      registerAuthPromptHandler(null);
      registerDialogHandler(null);
    };
  }, []);

  const handleError = useCallback(
    (err: unknown, targetWcPath?: string | null) => {
      const s = parseStructuredError(err);
      if (s?.kind === "Cancelled") return;
      if (s?.kind === "WorkingCopyLocked") {
        notifyForWc(targetWcPath, dict.toast.lockedMsg, "warn");
        if (
          activeWcPathRef.current &&
          (!targetWcPath || activeWcPathRef.current === targetWcPath)
        ) {
          setModal({ type: "cleanup", tab: "cleanup" });
        }
        return;
      }
      if (s?.kind === "WorkingCopyTooOld") {
        notifyForWc(targetWcPath, dict.toast.tooOldMsg, "warn");
        if (
          activeWcPathRef.current &&
          (!targetWcPath || activeWcPathRef.current === targetWcPath)
        ) {
          setModal({ type: "cleanup", tab: "upgrade" });
        }
        return;
      }
      const message =
        s?.kind === "AlreadyExists"
          ? fmt(dict.toast.alreadyExists, { path: s.details.path })
          : formatErrorMessage(err);
      notifyForWc(targetWcPath, message, "error");
    },
    [dict.toast.alreadyExists, dict.toast.lockedMsg, dict.toast.tooOldMsg, notifyForWc]
  );

  // Sync theme attribute on documentElement
  useEffect(() => {
    const apply = () => {
      const dark =
        theme === "dark" ||
        (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    };
    apply();
    if (theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
  }, [theme]);

  // Initial boot
  useEffect(() => {
    void (async () => {
      try {
        const [plat, cfg] = await Promise.all([api.getPlatform(), api.getConfig()]);
        setPlatform(plat);
        setConfig(cfg);
        setShowFullFile(Boolean(cfg.settings.diffShowFullFile));
        try {
          const ver = await api.getSvnVersion(cfg.settings.svnBinaryPath);
          setSvnVersion(ver);
        } catch {
          setSvnVersion(null);
        }
        if (cfg.workingCopies.length > 0) {
          setActiveWcPath(cfg.workingCopies[0].path);
        }
      } catch (err) {
        notify(formatErrorMessage(err), "error");
      }
    })();
  }, [notify]);

  // Listen to streaming activity logs
  useEffect(() => {
    const unlisten = listen<ActivityEvent>("svn:activity", (ev) => {
      const p = ev.payload;
      setActivityEvents((prev) => {
        const next = prev.length > 800 ? prev.slice(prev.length - 600) : prev;
        return [...next, p];
      });
      if ((p.stream === "stdout" || p.stream === "meta") && p.line.trim()) {
        setLatestActivityLine(p.line.trim());
      }
      setActiveTasks((prev) => {
        const next = new Set(prev);
        if (p.stream === "meta") next.add(p.taskId);
        else if (p.stream === "done") next.delete(p.taskId);
        return next;
      });
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  const loadDiffForEntry = useCallback(
    async (wcPath: string, entry: StatusEntry | null, ws = ignoreWs, full = showFullFile) => {
      diffReqIdRef.current += 1;
      const reqId = diffReqIdRef.current;
      const isDirWithoutDiff = Boolean(entry?.isDir) && entry?.relPath !== ".";
      if (!entry || isDirWithoutDiff || entry.isDir && entry.itemStatus === "unversioned" || entry.itemStatus === "ignored") {
        setDiff(null);
        setImageDiff(null);
        setDiffLoading(false);
        return;
      }
      setDiffLoading(true);
      try {
        const img = entry.isDir ? null : await api.imageDiff(wcPath, entry.relPath);
        if (reqId !== diffReqIdRef.current) return;
        if (img) {
          setImageDiff(img);
          setDiff(null);
        } else {
          setImageDiff(null);
          const d =
            entry.itemStatus === "unversioned"
              ? await api.previewUnversioned(wcPath, entry.relPath)
              : await api.diffWorking(wcPath, [entry.relPath], ws, full);
          if (reqId !== diffReqIdRef.current) return;
          setDiff(d);
        }
      } catch (err) {
        if (reqId === diffReqIdRef.current) {
          handleError(err);
        }
      } finally {
        if (reqId === diffReqIdRef.current) {
          setDiffLoading(false);
        }
      }
    },
    [handleError, ignoreWs, showFullFile]
  );

  const logPerfEvent = useCallback((line: string, durationMs?: number) => {
    console.info(`[AnchorSVN Perf] ${line}`);
    const ev: ActivityEvent = {
      taskId: "perf",
      command: "perf",
      stream: durationMs != null ? "done" : "meta",
      line,
      exitCode: durationMs != null ? 0 : null,
      durationMs: durationMs ?? null,
      timestamp: new Date().toISOString(),
    };
    setActivityEvents((prev) => {
      const next = prev.length > 800 ? prev.slice(prev.length - 600) : prev;
      return [...next, ev];
    });
  }, []);

  const cancelInFlightRefresh = useCallback(
    (reason?: string) => {
      const cur = inFlightRefreshRef.current;
      if (!cur) return;
      inFlightRefreshRef.current = null;
      for (const tid of cur.taskIds) {
        void api.cancelTask(tid).catch(() => {});
      }
      logPerfEvent(
        `[Perf] Cancelled in-flight refresh for "${baseName(cur.wcPath)}"${reason ? ` (${reason})` : ""}`
      );
    },
    [logPerfEvent]
  );

  const refreshWc = useCallback(
    async (
      wcPath: string,
      checkUpdates = false,
      incAll = includeAllFiles,
      opts?: {
        background?: boolean;
        reason?: "switch" | "manual" | "write" | "fs-watch" | "toggle-all";
        cacheHit?: boolean;
        invalidate?: {
          includeLog?: boolean;
          includeProps?: boolean;
          includeDiskStats?: boolean;
        };
      }
    ) => {
      const reason = opts?.reason ?? "manual";
      if (opts?.invalidate) {
        wcCache.markWcDirty(wcPath, opts.invalidate);
      } else if (reason === "manual" || reason === "write" || checkUpdates) {
        wcCache.markWcDirty(wcPath, {
          includeLog: true,
          includeProps: true,
          includeDiskStats: true,
        });
      }

      const startedForActiveWc = activeWcPathRef.current === wcPath;

      // Detached background refresh for an inactive WC (e.g. after a background Update/Commit finished):
      // Never cancel the currently active WC's refresh or touch its loading/selection state!
      if (!startedForActiveWc) {
        const tStart = performance.now();
        let infoMs = 0;
        let statusMs = 0;
        try {
          const [info, fetched] = await Promise.all([
            (async () => {
              const t0 = performance.now();
              const res = await api.wcInfo(wcPath, null);
              infoMs = Math.round(performance.now() - t0);
              return res;
            })(),
            (async () => {
              const t0 = performance.now();
              const res = await api.status(wcPath, checkUpdates, true, incAll);
              statusMs = Math.round(performance.now() - t0);
              return res;
            })(),
          ]);
          const totalMs = Math.round(performance.now() - tStart);
          const statuses = remoteStateRef.current.apply(wcPath, info.revision, fetched, checkUpdates);
          wcCache.setWcData(wcPath, info, statuses, incAll);
          dropStaleMergeMessage(wcPath, statuses);

          const modCount = statuses.filter((s) =>
            isModifiedLike(s.itemStatus, s.propsStatus, s.treeConflicted)
          ).length;
          const confCount = statuses.filter(
            (s) =>
              s.itemStatus === "conflicted" ||
              s.propsStatus === "conflicted" ||
              s.treeConflicted
          ).length;
          setWcChangeCounts((prev) => ({
            ...prev,
            [wcPath]: { modified: modCount, conflicted: confCount },
          }));

          if (wcCache.shouldUpsertWcMeta(wcPath, info)) {
            wcCache.markWcMetaUpserted(wcPath, info);
            void api
              .upsertWorkingCopy({
                id: wcPath,
                name: baseName(wcPath),
                path: wcPath,
                url: info.url,
                wcFormat: info.wcFormat ?? null,
                storePristine: info.storePristine ?? null,
                lastOpened: new Date().toISOString(),
              })
              .then((updatedCfg) => setConfig(updatedCfg))
              .catch(() => {});
          }

          // If the user switched back to this WC while the detached refresh was running, hydrate UI
          if (activeWcPathRef.current === wcPath) {
            setActiveWcInfo(info, wcPath);
            setStatusEntries(statuses);
            setHasCachedStatus(true);
          }

          logPerfEvent(
            `[Perf] Background cache refresh "${getWcDisplayName(wcPath)}": info ${infoMs}ms, status ${statusMs}ms, total ${totalMs}ms (${statuses.length} items)`,
            totalMs
          );
        } catch (err) {
          if (parseStructuredError(err)?.kind !== "Cancelled") {
            handleError(err, wcPath);
          }
        }
        return;
      }

      cancelInFlightRefresh(reason === "switch" ? "switched WC" : undefined);
      refreshSeqRef.current += 1;
      const seq = refreshSeqRef.current;
      const infoTaskId = crypto.randomUUID();
      const statusTaskId = crypto.randomUUID();
      inFlightRefreshRef.current = { seq, wcPath, taskIds: [infoTaskId, statusTaskId] };

      const isBackground = Boolean(opts?.background && !checkUpdates);
      setStatusLoading(true);
      const tStart = performance.now();
      let infoMs = 0;
      let statusMs = 0;

      try {
        await runTrackedOp(
          {
            kind: checkUpdates ? "check-updates" : "refresh",
            label: checkUpdates ? dict.loading.checkingUpdates : dict.loading.refreshing,
            wcPath,
            blocking: false,
            background: isBackground,
          },
          async () => {
            const infoPromise = (async () => {
              const t0 = performance.now();
              const res = await api.wcInfo(wcPath, null, null, infoTaskId);
              infoMs = Math.round(performance.now() - t0);
              return res;
            })();
            const statusPromise = (async () => {
              const t0 = performance.now();
              const res = await api.status(wcPath, checkUpdates, true, incAll, null, statusTaskId);
              statusMs = Math.round(performance.now() - t0);
              return res;
            })();

            const [info, fetched] = await Promise.all([infoPromise, statusPromise]);
            const statuses = remoteStateRef.current.apply(wcPath, info.revision, fetched, checkUpdates);
            const totalMs = Math.round(performance.now() - tStart);

            // Always persist fresh snapshot to cache for this wcPath
            wcCache.setWcData(wcPath, info, statuses, incAll);
            dropStaleMergeMessage(wcPath, statuses);

            const modCount = statuses.filter((s) =>
              isModifiedLike(s.itemStatus, s.propsStatus, s.treeConflicted)
            ).length;
            const confCount = statuses.filter(
              (s) =>
                s.itemStatus === "conflicted" ||
                s.propsStatus === "conflicted" ||
                s.treeConflicted
            ).length;
            setWcChangeCounts((prev) => ({
              ...prev,
              [wcPath]: { modified: modCount, conflicted: confCount },
            }));

            // Only persist bookmark metadata when URL/format/pristine actually changed (non-blocking)
            if (wcCache.shouldUpsertWcMeta(wcPath, info)) {
              wcCache.markWcMetaUpserted(wcPath, info);
              void api
                .upsertWorkingCopy({
                  id: wcPath,
                  name: baseName(wcPath),
                  path: wcPath,
                  url: info.url,
                  wcFormat: info.wcFormat ?? null,
                  storePristine: info.storePristine ?? null,
                  lastOpened: new Date().toISOString(),
                })
                .then((updatedCfg) => setConfig(updatedCfg))
                .catch(() => {});
            }

            // Discard UI updates if superseded by a newer refresh or WC switch
            if (seq !== refreshSeqRef.current || activeWcPathRef.current !== wcPath) {
              return;
            }

            setActiveWcInfo(info, wcPath);
            setStatusEntries(statuses);
            setHasCachedStatus(true);
            setSelectedPaths((prev) => {
              if (prev.size === 0) return prev;
              const valid = new Set(statuses.map((s) => s.relPath));
              let changed = false;
              const next = new Set<string>();
              for (const p of prev) {
                if (valid.has(p)) next.add(p);
                else changed = true;
              }
              return changed ? next : prev;
            });

            // Keep focused file & diff in sync
            const curFocused = focusedEntryRef.current;
            if (curFocused) {
              const still = statuses.find((s) => s.relPath === curFocused.relPath) ?? null;
              setFocusedEntry(still);
              if (still) {
                if (reason !== "switch" || !opts?.cacheHit) {
                  void loadDiffForEntry(wcPath, still);
                }
              } else {
                setDiff(null);
                setImageDiff(null);
              }
            }

            const modeTag = opts?.cacheHit
              ? "SWR revalidate"
              : reason === "switch"
              ? "Cold load"
              : reason === "fs-watch"
              ? "FS watch refresh"
              : reason === "write"
              ? "Post-write refresh"
              : checkUpdates
              ? "Check updates (-u)"
              : "Refresh";
            logPerfEvent(
              `[Perf] ${modeTag} "${getWcDisplayName(wcPath)}": info ${infoMs}ms, status ${statusMs}ms, total ${totalMs}ms (${statuses.length} items)`,
              totalMs
            );
          }
        );
      } catch (err) {
        if (seq === refreshSeqRef.current && parseStructuredError(err)?.kind !== "Cancelled") {
          handleError(err, wcPath);
        }
      } finally {
        if (inFlightRefreshRef.current?.seq === seq) {
          inFlightRefreshRef.current = null;
        }
        if (seq === refreshSeqRef.current) {
          setStatusLoading(false);
        }
      }
    },
    [
      cancelInFlightRefresh,
      dict.loading.checkingUpdates,
      dict.loading.refreshing,
      dropStaleMergeMessage,
      getWcDisplayName,
      handleError,
      includeAllFiles,
      loadDiffForEntry,
      logPerfEvent,
      runTrackedOp,
      setActiveWcInfo,
    ]
  );

  // When active WC changes: save previous selection, hydrate SWR cache instantly, attach LRU watcher, revalidate in background
  useEffect(() => {
    const prevWc = prevWcPathRef.current;
    if (prevWc && prevWc !== activeWcPath) {
      wcCache.saveWcUiSelection(
        prevWc,
        focusedEntryRef.current?.relPath ?? null,
        Array.from(selectedPathsRef.current)
      );
    }
    prevWcPathRef.current = activeWcPath;

    if (fsDebounceTimerRef.current != null) {
      window.clearTimeout(fsDebounceTimerRef.current);
      fsDebounceTimerRef.current = null;
    }

    diffReqIdRef.current += 1;

    if (!activeWcPath) {
      cancelInFlightRefresh("deselected WC");
      setActiveWcInfo(null);
      setStatusEntries([]);
      setHasCachedStatus(false);
      setFocusedEntry(null);
      setSelectedPaths(new Set());
      setDiff(null);
      setImageDiff(null);
      return;
    }

    const tSwitch = performance.now();
    setLogTarget(activeWcPath);

    // Non-blocking LRU watcher touch/attach (0ms when already in pool)
    void api
      .watchWorkingCopy(activeWcPath)
      .then(() => wcCache.markWatcherAttached(activeWcPath))
      .catch(() => {});

    const cached = wcCache.getWcSnapshot(activeWcPath, includeAllFiles);
    if (cached) {
      setActiveWcInfo(cached.info, activeWcPath);
      setStatusEntries(cached.entries);
      setHasCachedStatus(true);

      const validSet = new Set(cached.entries.map((e) => e.relPath));
      const restoredSelected = new Set(cached.selectedRelPaths.filter((p) => validSet.has(p)));
      const restoredFocused = cached.focusedRelPath
        ? cached.entries.find((e) => e.relPath === cached.focusedRelPath) ?? null
        : null;
      setSelectedPaths(restoredSelected);
      setFocusedEntry(restoredFocused);
      setDiff(null);
      setImageDiff(null);
      if (restoredFocused) {
        void loadDiffForEntry(activeWcPath, restoredFocused);
      }

      const hydrateMs = Math.max(0.1, performance.now() - tSwitch);
      const ageMs = Date.now() - cached.updatedAt;

      if (!cached.dirty && cached.watcherAttached && ageMs < 5000) {
        cancelInFlightRefresh("switched to fresh cached WC");
        setStatusLoading(false);
        logPerfEvent(
          `[Perf] Switch "${getWcDisplayName(activeWcPath)}": instant cache hit (${hydrateMs.toFixed(1)}ms, fresh ${Math.round(ageMs)}ms ago — skipped svn status)`,
          Math.round(hydrateMs)
        );
      } else {
        logPerfEvent(
          `[Perf] Switch "${getWcDisplayName(activeWcPath)}": instant cache hit (${hydrateMs.toFixed(1)}ms), revalidating in background…`
        );
        void refreshWc(activeWcPath, false, includeAllFiles, {
          background: true,
          reason: "switch",
          cacheHit: true,
        });
      }
    } else {
      setActiveWcInfo(wcCache.getWcInfo(activeWcPath), activeWcPath);
      setStatusEntries([]);
      setHasCachedStatus(false);
      setFocusedEntry(null);
      setSelectedPaths(new Set());
      setDiff(null);
      setImageDiff(null);
      void refreshWc(activeWcPath, false, includeAllFiles, {
        background: false,
        reason: "switch",
        cacheHit: false,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWcPath]);

  // Listen to debounced FS changes from the LRU watcher pool (invalidates both active and inactive WC caches)
  useEffect(() => {
    const unlisten = listen<string>("wc:fs-changed", (ev) => {
      const changedWc = ev.payload;
      if (!changedWc) return;
      wcCache.markWcDirty(changedWc, { includeLog: true, includeProps: true, includeDiskStats: true });

      const changedWcBusy = activeOpsRef.current.some(
        (op) => !op.background && (!op.wcPath || op.wcPath === changedWc)
      );

      if (activeWcPath && changedWc === activeWcPath && !changedWcBusy) {
        if (fsDebounceTimerRef.current != null) {
          window.clearTimeout(fsDebounceTimerRef.current);
        }
        fsDebounceTimerRef.current = window.setTimeout(() => {
          fsDebounceTimerRef.current = null;
          if (activeWcPathRef.current === changedWc) {
            void refreshWc(changedWc, false, includeAllFiles, {
              background: true,
              reason: "fs-watch",
              cacheHit: true,
            });
          }
        }, 250);
      }
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [activeWcPath, includeAllFiles, refreshWc]);

  const remoteCheckMinutes = config?.settings.remoteCheckMinutes ?? 0;
  useEffect(() => {
    if (!activeWcPath || remoteCheckMinutes <= 0) return;
    const wcPath = activeWcPath;
    const timer = window.setInterval(async () => {
      if (activeOpsRef.current.some((op) => !op.background)) return;
      try {
        const before = await api.wcInfo(wcPath, null);
        const entries = await api.remoteStatusQuiet(wcPath);
        if (activeWcPathRef.current !== wcPath || activeOpsRef.current.some((op) => !op.background)) return;
        remoteStateRef.current.apply(wcPath, before.revision, entries, true);
        void refreshWc(wcPath, false, includeAllFiles, {
          background: true,
          reason: "fs-watch",
          cacheHit: true,
        });
      } catch {
        // Offline or credentials needed: the manual check reports it.
      }
    }, remoteCheckMinutes * 60_000);
    return () => window.clearInterval(timer);
  }, [activeWcPath, includeAllFiles, refreshWc, remoteCheckMinutes]);

  const modifiedCount = useMemo(
    () => statusEntries.filter((s) => isModifiedLike(s.itemStatus, s.propsStatus, s.treeConflicted)).length,
    [statusEntries]
  );
  const incomingCount = useMemo(
    () => statusEntries.filter((s) => s.repoItemStatus && s.repoItemStatus !== "none").length,
    [statusEntries]
  );

  const hasBlockingOverlay = Boolean(primaryBlockingOp && !modal && !authModal && !dialogModal);
  const activityElevated = activityOpen && (hasBlockingOverlay || Boolean(modal));

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (authModal) {
          authModal.resolve(null);
          setAuthModal(null);
          return;
        }
        if (dialogModal) {
          dialogModal.resolve(dialogModal.req.kind === "confirm" ? false : null);
          setDialogModal(null);
          return;
        }
        if (contextMenu) {
          setContextMenu(null);
          return;
        }
        if (activityElevated) {
          setActivityOpen(false);
          return;
        }
        if (modal) {
          if (!busy) setModal(null);
          return;
        }
      }
      if (!(e.metaKey || e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      if (k === "r" && activeWcPath && !busy) {
        e.preventDefault();
        void refreshWc(activeWcPath, false, includeAllFiles);
      } else if (k === "u" && e.shiftKey && activeWcPath && !busy) {
        e.preventDefault();
        void refreshWc(activeWcPath, true, includeAllFiles);
      } else if (k === "u" && activeWcPath && !busy) {
        e.preventDefault();
        void handleUpdate();
      } else if (k === "k" && activeWcPath && !busy) {
        e.preventDefault();
        setModal({ type: "commit" });
      } else if (k === "j") {
        e.preventDefault();
        setActivityOpen((v) => !v);
      } else if (k === "s" && (platform === "macos" ? e.ctrlKey : e.shiftKey)) {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (k === ",") {
        e.preventDefault();
        setModal({ type: "settings" });
      } else if (["1", "2", "3", "4", "5", "6", "7"].includes(k) && activeWcPath) {
        const tabs: ActiveTab[] = ["status", "log", "blame", "repo", "properties", "shelves", "info"];
        setActiveTab(tabs[Number(k) - 1]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWcPath, activityElevated, authModal, busy, contextMenu, dialogModal, includeAllFiles, modal, platform, refreshWc]);

  useEffect(() => {
    localStorage.setItem("anchor.sidebarOpen", sidebarOpen ? "1" : "0");
  }, [sidebarOpen]);

  useEffect(() => {
    localStorage.setItem("anchor.activityOpen", activityOpen ? "1" : "0");
  }, [activityOpen]);

  const handleOpenExistingWc = async () => {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected !== "string") return;
    try {
      await runTrackedOp(
        { kind: "open-wc", label: dict.loading.openingWc, blocking: true },
        async () => {
          const info = await api.wcInfo(selected);
          const updated = await api.upsertWorkingCopy({
            id: selected,
            name: baseName(selected),
            path: selected,
            url: info.url,
            wcFormat: info.wcFormat ?? null,
            storePristine: info.storePristine ?? null,
            lastOpened: new Date().toISOString(),
          });
          setConfig(updated);
          setActiveRepoUrl(null);
          setActiveWcPath(selected);
          setActiveTab("status");
        }
      );
    } catch (err) {
      handleError(err);
    }
  };

  const handleCreateLocalRepo = async () => {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected !== "string") return;
    try {
      await runTrackedOp(
        { kind: "create-repo", label: dict.loading.creatingRepo, blocking: true },
        async () => {
          const repoUrl = await api.createLocalRepo(selected);
          await api.remoteMkdir(`${repoUrl}/trunk`, "Initial trunk", true);
          await api.remoteMkdir(`${repoUrl}/branches`, "Initial branches", true);
          await api.remoteMkdir(`${repoUrl}/tags`, "Initial tags", true);
          const updated = await api.upsertRepository({
            id: crypto.randomUUID(),
            name: baseName(selected),
            url: repoUrl,
          });
          setConfig(updated);
          setActiveWcPath(null);
          setActiveRepoUrl(repoUrl);
          setActiveTab("repo");
          notify(`${dict.toast.repoCreated}: ${repoUrl}`, "success");
        }
      );
    } catch (err) {
      handleError(err);
    }
  };

  const handleAddRepo = () => {
    setModal({ type: "addRepo" });
  };

  const handleSubmitAddRepo = async (url: string, name: string) => {
    try {
      const updated = await api.upsertRepository({
        id: crypto.randomUUID(),
        name: name.trim(),
        url: url.trim(),
      });
      setConfig(updated);
      setActiveWcPath(null);
      setActiveRepoUrl(url.trim());
      setActiveTab("repo");
    } catch (err) {
      handleError(err);
      throw err;
    }
  };

  const handleCheckout = async (opts: CheckoutOptions) => {
    const taskId = crypto.randomUUID();
    try {
      await runTrackedOp(
        { kind: "checkout", label: dict.loading.checkingOut, blocking: false, taskId },
        async () => {
          await api.checkout(opts, taskId);
          notify(dict.toast.checkedOut, "success");
          const info = await api.wcInfo(opts.targetDir);
          const updated = await api.upsertWorkingCopy({
            id: opts.targetDir,
            name: baseName(opts.targetDir),
            path: opts.targetDir,
            url: info.url,
            wcFormat: info.wcFormat ?? null,
            storePristine: info.storePristine ?? null,
            lastOpened: new Date().toISOString(),
          });
          setConfig(updated);
          setActiveRepoUrl(null);
          setActiveWcPath(opts.targetDir);
          setActiveTab("status");
        }
      );
    } catch (err) {
      handleError(err);
      throw err;
    }
  };

  const notifyUpdate = (wcPath: string, res: UpdateResult, switched: boolean) => {
    const { message, kind } = describeUpdate(dict, res, switched);
    const paths = res.changes.filter((c) => c.action === "conflicted").map((c) => c.path);
    notifyForWc(
      wcPath,
      message,
      kind,
      paths.length > 0
        ? {
            label: dict.toast.resolveConflicts,
            run: () => {
              setActiveRepoUrl(null);
              setActiveWcPath(wcPath);
              setActiveTab("status");
              setModal({ type: "conflictResolver", paths });
            },
          }
        : undefined
    );
  };

  const handleUndoRevert = async (wcPath: string, shelfId: string) => {
    try {
      await runTrackedOp(
        { kind: "undo-revert", label: dict.loading.applyingShelf, wcPath, blocking: true },
        async () => {
          const res = await api.shelfPop(shelfId);
          const { message, kind } = describeShelfApply(dict, res);
          notifyForWc(wcPath, kind === "success" ? dict.toast.revertUndone : message, kind);
          await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      handleError(err, wcPath);
    }
  };

  const handleRevert = async (wcPath: string, paths: string[], backup = true) => {
    try {
      await runTrackedOp(
        { kind: "revert", label: dict.loading.reverting, wcPath, blocking: true },
        async () => {
          const saved = await api.revert(wcPath, paths, true, backup);
          notifyForWc(
            wcPath,
            dict.toast.reverted,
            "success",
            saved
              ? { label: dict.toast.undo, run: () => void handleUndoRevert(wcPath, saved.id) }
              : undefined
          );
          await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      const kind = parseStructuredError(err)?.kind;
      if (!backup || kind === "Cancelled" || kind === "WorkingCopyLocked" || kind === "WorkingCopyTooOld") {
        handleError(err, wcPath);
        return;
      }
      const ok = await confirmDialog({
        title: dict.status.ctxRevert,
        message: fmt(dict.status.confirmRevertNoBackup, { error: formatErrorMessage(err) }),
        confirmLabel: dict.common.confirm,
        danger: true,
      });
      if (ok) await handleRevert(wcPath, paths, false);
    }
  };

  /** Shared frame for small write actions started from the file list. */
  const runWrite = async (wcPath: string, kind: string, label: string, fn: () => Promise<void>) => {
    try {
      await runTrackedOp({ kind, label, wcPath, blocking: true }, async () => {
        await fn();
        await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
      });
    } catch (err) {
      handleError(err, wcPath);
    }
  };

  const handleRevertToRev = async (path: string, rev: number) => {
    if (!activeWcPath) return;
    const wcPath = activeWcPath;
    const ok = await confirmDialog({
      title: dict.log.revertToRev,
      message: fmt(dict.log.confirmRevertToRev, { name: baseName(path), rev }),
      confirmLabel: dict.common.confirm,
    });
    if (!ok) return;
    await runWrite(wcPath, "revert-to-rev", dict.loading.reverting, async () => {
      const res = await api.revertToRevision(wcPath, path, rev);
      if (res.conflicts > 0) notifyUpdate(wcPath, { ...res, revision: rev }, false);
      else notifyForWc(wcPath, fmt(dict.toast.revertedToRev, { rev, count: res.changes.length }), "success");
    });
  };

  /** Locks files; when someone else holds a lock, shows who and offers to take it over. */
  const handleLock = async (wcPath: string, paths: string[], message: string, force = false) => {
    try {
      await runTrackedOp(
        { kind: "lock", label: dict.loading.locking, wcPath, blocking: true },
        async () => {
          await api.lock(wcPath, paths, message, force);
          await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      const text = formatErrorMessage(err);
      if (force || !text.includes("W160035")) {
        handleError(err, wcPath);
        return;
      }
      const holders = [...text.matchAll(/Path '(.+?)' is already locked by user '(.+?)'/g)]
        .map(([, path, user]) => `• ${path} (${user})`)
        .join("\n");
      const ok = await confirmDialog({
        title: dict.status.lockTakenTitle,
        message: `${dict.status.lockTaken}\n\n${holders || text}`,
        confirmLabel: dict.status.lockSteal,
        danger: true,
      });
      if (ok) await handleLock(wcPath, paths, message, true);
    }
  };

  const handleShelve = async (wcPath: string, paths: string[]) => {
    const answer = await promptDialog({
      title: dict.status.ctxShelve,
      message: fmt(dict.shelves.shelveSelected, { count: paths.length }),
      fields: [{ key: "name", label: dict.shelves.nameLabel }],
      confirmLabel: dict.common.save,
    });
    if (!answer) return;
    try {
      await runTrackedOp(
        { kind: "shelve", label: dict.loading.shelving, wcPath, blocking: true },
        async () => {
          const name = answer.name?.trim() || `Shelf ${new Date().toLocaleTimeString()}`;
          await api.shelfCreate(wcPath, paths, name, "", true);
          notifyForWc(wcPath, dict.toast.shelved, "success", {
            label: dict.common.open,
            run: () => {
              setActiveRepoUrl(null);
              setActiveWcPath(wcPath);
              setActiveTab("shelves");
            },
          });
          await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      handleError(err, wcPath);
    }
  };

  const handleUpdate = async (revision?: string, paths: string[] = []) => {
    const targetWcPath = activeWcPath;
    if (!targetWcPath) return;
    const taskId = crypto.randomUUID();
    try {
      await runTrackedOp(
        {
          kind: "update",
          label: dict.loading.updating,
          wcPath: targetWcPath,
          blocking: true,
          taskId,
        },
        async () => {
          const res = await api.update(targetWcPath, paths, revision ?? null, null, false, null, taskId);
          if (paths.length === 0) remoteStateRef.current.clear(targetWcPath);
          notifyUpdate(targetWcPath, res, false);
          await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      handleError(err, targetWcPath);
    }
  };

  const handleCommit = async (paths: string[], message: string, keepLocks: boolean) => {
    const targetWcPath = activeWcPath;
    if (!targetWcPath) return;
    const tag = activeWcInfo?.url.match(/\/tags\/([^/]+)/)?.[1];
    if (tag) {
      const ok = await confirmDialog({
        title: dict.modals.commit.tagTitle,
        message: fmt(dict.modals.commit.tagWarning, { tag: decodeURIComponent(tag) }),
        confirmLabel: dict.modals.commit.tagConfirm,
        danger: true,
      });
      if (!ok) throw new Error("cancelled");
    }
    const taskId = crypto.randomUUID();
    try {
      await runTrackedOp(
        {
          kind: "commit",
          label: dict.loading.committing,
          wcPath: targetWcPath,
          blocking: false,
          taskId,
        },
        async () => {
          const entryMap = new Map(statusEntries.map((e) => [e.relPath, e]));
          const unversionedPaths = paths.filter((p) => entryMap.get(p)?.itemStatus === "unversioned");
          const missingPaths = paths.filter((p) => entryMap.get(p)?.itemStatus === "missing");

          if (unversionedPaths.length > 0) {
            await api.add(targetWcPath, unversionedPaths, false, true);
          }
          if (missingPaths.length > 0) {
            await api.delete(targetWcPath, missingPaths, false, false);
          }

          const send = () => api.commit(targetWcPath, paths, message, keepLocks, null, null, taskId);
          const res = await send().catch(async (err) => {
            if (parseStructuredError(err)?.kind !== "OutOfDate") throw err;
            const ok = await confirmDialog({
              title: dict.modals.commit.outOfDateTitle,
              message: dict.modals.commit.outOfDate,
              confirmLabel: dict.modals.commit.updateAndRetry,
            });
            if (!ok) throw { kind: "Cancelled" };
            const updated = await api.update(targetWcPath, [], null, null, false, null, taskId);
            remoteStateRef.current.clear(targetWcPath);
            if (updated.conflicts > 0 || updated.skipped > 0) {
              setModal(null);
              notifyUpdate(targetWcPath, updated, false);
              await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
              throw { kind: "Cancelled" };
            }
            return send();
          });
          saveCommitDraft(targetWcPath, "");
          const committedRev = res.stdout.match(/Committed revision (\d+)/)?.[1];
          if (paths.includes(".")) {
            setMergeMessages(({ [targetWcPath]: _used, ...rest }) => rest);
          }
          notifyForWc(
            targetWcPath,
            committedRev ? fmt(dict.toast.committedAs, { rev: committedRev }) : dict.toast.committed,
            "success"
          );
          const cfg = await api.getConfig();
          setConfig(cfg);
          if (activeWcPathRef.current === targetWcPath) {
            setSelectedPaths(new Set());
          } else {
            wcCache.saveWcUiSelection(targetWcPath, null, []);
          }
          await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      handleError(err, targetWcPath);
      throw err;
    }
  };

  const handleQuickCommit = async (message: string, paths: string[]) => {
    const rootEntry = statusEntries.find((e) => e.relPath === "." && e.propsStatus === "modified");
    let targets = paths;
    if (activeWcPath && rootEntry && !paths.includes(".") && (await rootMergeinfoChanged(activeWcPath))) {
      const t = dict.modals.commit;
      const include = await confirmDialog({
        title: t.quickMergeinfoTitle,
        message: t.quickMergeinfo,
        confirmLabel: t.quickMergeinfoConfirm,
      });
      if (!include) throw new Error("cancelled");
      targets = [".", ...paths];
    }
    await handleCommit(targets, message, false);
  };

  const handleBranchTag = async (
    src: string,
    dst: string,
    message: string,
    revision: string | null,
    parents: boolean,
    switchAfter: boolean
  ) => {
    const targetWcPath = activeWcPath;
    try {
      await runTrackedOp(
        {
          kind: "branch-tag",
          label: dict.loading.branching,
          wcPath: targetWcPath,
          blocking: false,
        },
        async () => {
          await api.copy(src, dst, message, revision, parents);
          notifyForWc(targetWcPath, fmt(dict.toast.created, { url: dst }), "success");
          if (targetWcPath && !switchAfter) {
            await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
          }
        }
      );
      if (switchAfter) await handleSwitch(dst, null, false);
    } catch (err) {
      handleError(err, targetWcPath);
      throw err;
    }
  };

  const handleMerge = async (opts: MergeOptions): Promise<MergeResult> => {
    const targetWcPath = opts.wcPath;
    const taskId = crypto.randomUUID();
    try {
      return await runTrackedOp(
        {
          kind: "merge",
          label: opts.dryRun ? dict.loading.dryRunningMerge : dict.loading.merging,
          wcPath: targetWcPath,
          blocking: false,
          taskId,
        },
        async () => {
          if (opts.dryRun) return api.merge(opts, taskId);
          try {
            const res = await api.merge(opts, taskId);
            const t = dict.modals.merge;
            if (res.interrupted) {
              notifyForWc(targetWcPath, t.toastInterrupted, "warn");
            } else if (res.conflicts.length > 0) {
              notifyForWc(targetWcPath, fmt(t.toastConflicts, { count: res.conflicts.length }), "warn");
            } else if (res.changes.length === 0) {
              notifyForWc(targetWcPath, t.toastNothing, "info");
            } else {
              notifyForWc(targetWcPath, dict.toast.merged, "success");
            }
            return res;
          } finally {
            // A cancelled or failed merge can leave changes behind.
            await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
          }
        }
      );
    } catch (err) {
      handleError(err, targetWcPath);
      throw err;
    }
  };

  const handleSwitch = async (url: string, revision: string | null, ignoreAncestry: boolean) => {
    const targetWcPath = activeWcPath;
    if (!targetWcPath) return;
    const taskId = crypto.randomUUID();
    try {
      await runTrackedOp(
        {
          kind: "switch",
          label: dict.loading.switching,
          wcPath: targetWcPath,
          blocking: false,
          taskId,
        },
        async () => {
          const res = await api.switchUrl(targetWcPath, url, revision, ignoreAncestry, null, taskId);
          remoteStateRef.current.clear(targetWcPath);
          notifyUpdate(targetWcPath, res, true);
          await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      handleError(err, targetWcPath);
      throw err;
    }
  };

  const handleRelocate = async (fromUrl: string, toUrl: string) => {
    const targetWcPath = activeWcPath;
    if (!targetWcPath) return;
    try {
      await runTrackedOp(
        {
          kind: "relocate",
          label: dict.loading.relocating,
          wcPath: targetWcPath,
          blocking: false,
        },
        async () => {
          await api.relocate(targetWcPath, fromUrl, toUrl);
          notifyForWc(targetWcPath, dict.toast.relocated, "success");
          await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      handleError(err, targetWcPath);
      throw err;
    }
  };

  const handleCleanup = async (opts: CleanupOptions) => {
    const targetWcPath = opts.wcPath || activeWcPath;
    try {
      await runTrackedOp(
        {
          kind: "cleanup",
          label: dict.loading.cleaning,
          wcPath: targetWcPath,
          blocking: false,
        },
        async () => {
          await api.cleanup(opts);
          notifyForWc(targetWcPath, dict.toast.cleaned, "success");
          if (targetWcPath) await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      handleError(err, targetWcPath);
      throw err;
    }
  };

  const handleUpgrade = async (
    compatibleVersion: string | null,
    enableNoPristine: boolean
  ) => {
    const targetWcPath = activeWcPath;
    if (!targetWcPath) return;
    const taskId = crypto.randomUUID();
    try {
      await runTrackedOp(
        {
          kind: "upgrade",
          label: dict.loading.upgrading,
          wcPath: targetWcPath,
          taskId,
          blocking: false,
        },
        async () => {
          const res = await api.upgrade(
            targetWcPath,
            compatibleVersion,
            enableNoPristine,
            null,
            taskId
          );
          if (enableNoPristine) {
            if (!res.upgradedFormat && !res.enabledNoPristine && res.freedBytes === 0) {
              notifyForWc(targetWcPath, dict.toast.alreadyNoPristine, "info");
            } else if (res.freedBytes > 0) {
              notifyForWc(
                targetWcPath,
                fmt(dict.toast.upgradedWithReclaim, {
                  freed: formatBytes(res.freedBytes),
                  count: res.dehydratedCount,
                }),
                "success"
              );
            } else {
              notifyForWc(targetWcPath, dict.toast.upgradedNoPristine, "success");
            }
          } else {
            notifyForWc(targetWcPath, dict.toast.upgraded, "success");
          }
          wcCache.markWcDirty(targetWcPath, {
            includeLog: true,
            includeProps: true,
            includeDiskStats: true,
          });
          await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
        }
      );
    } catch (err) {
      handleError(err, targetWcPath);
      throw err;
    }
  };

  const handleSaveSettings = async (next: AppSettings) => {
    try {
      const updated = await api.updateSettings(next);
      setConfig(updated);
      const nextFull = Boolean(updated.settings.diffShowFullFile);
      if (nextFull !== showFullFile) {
        setShowFullFile(nextFull);
        if (activeWcPathRef.current && focusedEntryRef.current) {
          void loadDiffForEntry(activeWcPathRef.current, focusedEntryRef.current, ignoreWs, nextFull);
        }
      }
      try {
        const ver = await api.getSvnVersion(next.svnBinaryPath);
        setSvnVersion(ver);
      } catch {
        setSvnVersion(null);
      }
    } catch (err) {
      handleError(err);
    }
  };

  const toggleDiffShowFullFile = useCallback(() => {
    setShowFullFile((prev) => {
      const next = !prev;
      setConfig((curCfg) => {
        if (!curCfg) return curCfg;
        const nextSettings: AppSettings = { ...curCfg.settings, diffShowFullFile: next };
        void api.updateSettings(nextSettings).catch(() => {});
        return { ...curCfg, settings: nextSettings };
      });
      if (activeWcPathRef.current && focusedEntryRef.current) {
        void loadDiffForEntry(activeWcPathRef.current, focusedEntryRef.current, ignoreWs, next);
      }
      return next;
    });
  }, [ignoreWs, loadDiffForEntry]);

  const toggleLang = () => {
    if (!config) return;
    void handleSaveSettings({
      ...config.settings,
      language: config.settings.language === "zh" ? "en" : "zh",
    });
  };

  const cycleTheme = () => {
    if (!config) return;
    const order: Array<"system" | "light" | "dark"> = ["system", "light", "dark"];
    const next = order[(order.indexOf(config.settings.theme) + 1) % order.length];
    void handleSaveSettings({ ...config.settings, theme: next });
  };

  const copyText = async (text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error("Clipboard API unavailable");
      }
      notify(dict.common.copied, "info");
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (!ok) throw new Error("Copy failed");
        notify(dict.common.copied, "info");
      } catch (err) {
        handleError(err);
      }
    }
  };

  const openCompareRevision = (
    relPath: string,
    opts?: {
      initialRevision?: string | null;
      initialRightRevision?: string | null;
      repoTargetUrl?: string | null;
      itemStatus?: string | null;
      wcPathOverride?: string | null;
    }
  ) => {
    const resolvedWcPath =
      opts?.wcPathOverride !== undefined ? (opts.wcPathOverride ?? "") : (activeWcPath ?? "");
    if (!resolvedWcPath && !opts?.repoTargetUrl) return;
    if (opts?.itemStatus === "unversioned" || opts?.itemStatus === "ignored") {
      notify(dict.compare.unversionedWarn, "warn");
      return;
    }
    setModal({
      type: "compareRevision",
      wcPath: resolvedWcPath,
      relPath,
      repoTargetUrl: opts?.repoTargetUrl ?? null,
      initialRevision: opts?.initialRevision ?? null,
      initialRightRevision: opts?.initialRightRevision ?? null,
    });
  };

  const openRevisionCompare = (opts: {
    target: string;
    wcPath?: string | null;
    scopeLabel: string;
    initialLeftRev?: string | null;
    initialRightRev?: string | null;
  }) => {
    if (!opts.target.trim()) return;
    setModal({
      type: "revisionCompare",
      target: opts.target,
      wcPath: opts.wcPath ?? null,
      scopeLabel: opts.scopeLabel,
      initialLeftRev: opts.initialLeftRev ?? null,
      initialRightRev: opts.initialRightRev ?? null,
    });
  };

  const mapRepoPathToWcRelPath = (
    repoPath: string
  ): { relPath: string; repoTargetUrl: string } | null => {
    if (!activeWcInfo?.repoRoot || !activeWcInfo?.url) return null;
    const root = activeWcInfo.repoRoot.replace(/\/+$/, "");
    const wcUrl = activeWcInfo.url.replace(/\/+$/, "");
    const normalizedRepoPath = repoPath.startsWith("/") ? repoPath : `/${repoPath}`;
    const repoTargetUrl = `${root}${normalizedRepoPath}`;

    let wcPrefix = "";
    if (wcUrl.startsWith(root)) {
      wcPrefix = wcUrl.slice(root.length).replace(/\/+$/, "");
    }
    let decodedPrefix = wcPrefix;
    try {
      decodedPrefix = decodeURIComponent(wcPrefix);
    } catch {
      decodedPrefix = wcPrefix;
    }

    if (!decodedPrefix) {
      return {
        relPath: normalizedRepoPath.replace(/^\/+/, ""),
        repoTargetUrl,
      };
    }
    if (normalizedRepoPath.startsWith(`${decodedPrefix}/`)) {
      return {
        relPath: normalizedRepoPath.slice(decodedPrefix.length + 1),
        repoTargetUrl,
      };
    }
    return null;
  };

  const openLogPathContextMenu = (
    e: React.MouseEvent,
    logPath: LogPath,
    rev: number,
    onViewCommitDiff: () => void
  ) => {
    e.preventDefault();
    e.stopPropagation();

    const isFile = logPath.kind !== "dir";
    const items: ContextMenuItem[] = [
      ...(activeWcPath && activeWcInfo && isFile
        ? [
            {
              id: "log-compare-wc",
              label: `${dict.log.compareWithWc} (r${rev})`,
              icon: <GitCompare size={13} />,
              onClick: () => {
                const mapped = mapRepoPathToWcRelPath(logPath.path);
                if (!mapped) {
                  notify(dict.compare.outsideWcWarn, "warn");
                  return;
                }
                openCompareRevision(mapped.relPath, {
                  initialRevision: String(rev),
                  repoTargetUrl: mapped.repoTargetUrl,
                });
              },
            },
            {
              id: "log-compare-rev",
              label: dict.log.compareWithRev,
              icon: <History size={13} />,
              onClick: () => {
                const mapped = mapRepoPathToWcRelPath(logPath.path);
                if (!mapped) {
                  notify(dict.compare.outsideWcWarn, "warn");
                  return;
                }
                openCompareRevision(mapped.relPath, {
                  initialRevision: null,
                  repoTargetUrl: mapped.repoTargetUrl,
                });
              },
            },
            { id: "s-log-cmp", label: "", separator: true },
          ]
        : []),
      {
        id: "log-view-diff",
        label: dict.log.viewCommitDiff,
        icon: <FileDiff size={13} />,
        onClick: onViewCommitDiff,
      },
      {
        id: "log-copy-path",
        label: dict.status.ctxCopyRelPath,
        icon: <Copy size={13} />,
        onClick: () => {
          void copyText(logPath.path);
        },
      },
    ];

    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const openStatusContextMenu = (e: React.MouseEvent, entry: StatusEntry) => {
    e.preventDefault();
    e.stopPropagation();
    if (!activeWcPath) return;

    const wcPath = activeWcPath;
    const targets = selectedPaths.has(entry.relPath)
      ? Array.from(selectedPaths)
      : [entry.relPath];
    const targetEntries = targets.map(
      (p) => statusEntries.find((x) => x.relPath === p) ?? entry
    );

    const isUnversioned = entry.itemStatus === "unversioned";
    const isIgnored = entry.itemStatus === "ignored";
    const isMissing = entry.itemStatus === "missing";
    const isDeleted = entry.itemStatus === "deleted";
    const isAdded = entry.itemStatus === "added";
    const isLocked = Boolean(entry.lockOwner);
    const isRoot = entry.relPath === ".";
    const fileExistsLocally = !isDeleted && !isMissing;

    const canDiff = (!entry.isDir || isRoot) && !isUnversioned && !isIgnored;
    const commitableTargets = targetEntries
      .filter((se) => isCommitableStatus(se.itemStatus, se.propsStatus))
      .map((se) => se.relPath);
    const revertableTargets = targetEntries
      .filter(
        (se) =>
          se.itemStatus !== "unversioned" &&
          se.itemStatus !== "ignored" &&
          isModifiedLike(se.itemStatus, se.propsStatus, se.treeConflicted)
      )
      .map((se) => se.relPath);
    const conflictedTargets = targetEntries
      .filter(
        (se) =>
          se.itemStatus === "conflicted" ||
          se.propsStatus === "conflicted" ||
          se.treeConflicted
      )
      .map((se) => se.relPath);
    const unversionedExts = [
      ...new Set(
        targetEntries
          .filter((se) => se.itemStatus === "unversioned" && !se.isDir)
          .map((se) => baseName(se.relPath).match(/.(\.[^.]+)$/)?.[1])
          .filter((ext): ext is string => Boolean(ext))
          .map((ext) => `*${ext}`)
      ),
    ];
    const renamePair =
      targetEntries.length === 2
        ? {
            from: targetEntries.find((se) => se.itemStatus === "missing")?.relPath,
            to: targetEntries.find((se) => se.itemStatus === "unversioned")?.relPath,
          }
        : null;
    const updatableTargets = targetEntries
      .filter((se) => !["unversioned", "ignored", "added", "external"].includes(se.itemStatus))
      .map((se) => se.relPath);
    const shelvableTargets = targetEntries
      .filter(
        (se) =>
          isTrackedCommitableStatus(se.itemStatus, se.propsStatus) &&
          !conflictedTargets.includes(se.relPath)
      )
      .map((se) => se.relPath);
    const unversionedTargets = targetEntries
      .filter((se) => se.itemStatus === "unversioned")
      .map((se) => se.relPath);
    const deletableTrackedTargets = targetEntries
      .filter(
        (se) =>
          se.relPath !== "." &&
          se.itemStatus !== "unversioned" &&
          se.itemStatus !== "ignored" &&
          se.itemStatus !== "deleted"
      )
      .map((se) => se.relPath);
    const keepLocalDeletableTargets = targetEntries
      .filter(
        (se) =>
          se.relPath !== "." &&
          se.itemStatus !== "unversioned" &&
          se.itemStatus !== "ignored" &&
          se.itemStatus !== "deleted" &&
          se.itemStatus !== "missing"
      )
      .map((se) => se.relPath);
    const changelistableTargets = targetEntries
      .filter(
        (se) =>
          !se.isDir &&
          se.itemStatus !== "unversioned" &&
          se.itemStatus !== "ignored"
      )
      .map((se) => se.relPath);
    const inChangelistTargets = targetEntries
      .filter((se) => Boolean(se.changelist))
      .map((se) => se.relPath);
    const lockableTargets = targetEntries
      .filter(
        (se) =>
          !se.isDir &&
          se.itemStatus !== "unversioned" &&
          se.itemStatus !== "ignored" &&
          se.itemStatus !== "added" &&
          se.itemStatus !== "deleted" &&
          se.itemStatus !== "missing"
      )
      .map((se) => se.relPath);

    const canRename =
      targets.length === 1 && !isRoot && !isUnversioned && !isIgnored && !isMissing && !isDeleted;
    const canLockOrUnlock =
      !entry.isDir &&
      !isUnversioned &&
      !isIgnored &&
      !isAdded &&
      !isDeleted &&
      !isMissing &&
      lockableTargets.length > 0;
    const canViewLog = !isUnversioned && !isIgnored && !isAdded;
    const canViewBlame =
      !entry.isDir && !isUnversioned && !isIgnored && !isAdded && !isDeleted && !isMissing;
    const canViewProps = !isUnversioned && !isIgnored;

    const revealPath = fileExistsLocally
      ? entry.path
      : (() => {
          const dirRel = parentDir(entry.relPath);
          return dirRel ? joinPath(wcPath, dirRel) : wcPath;
        })();

    const items: ContextMenuItem[] = [
      // Group 1: Inspect & Open
      ...(canDiff
        ? [
            {
              id: "diff",
              label: dict.status.ctxDiff,
              icon: <FileDiff size={13} />,
              onClick: () => {
                setFocusedEntry(entry);
                void loadDiffForEntry(wcPath, entry);
              },
            },
          ]
        : []),
      ...(!entry.isDir
        ? [
            {
              id: "compare-rev",
              label: dict.status.ctxCompareRev,
              icon: <GitCompare size={13} />,
              onClick: () => {
                openCompareRevision(entry.relPath, { itemStatus: entry.itemStatus });
              },
            },
          ]
        : !isUnversioned && !isIgnored
        ? [
            {
              id: "compare-dir-revs",
              label: dict.status.ctxCompareDirRevs,
              icon: <GitCompare size={13} />,
              onClick: () => {
                openRevisionCompare({
                  target: entry.path,
                  wcPath,
                  scopeLabel: entry.relPath || baseName(entry.path),
                  initialLeftRev: "BASE",
                  initialRightRev: "HEAD",
                });
              },
            },
          ]
        : []),
      ...(fileExistsLocally
        ? [
            {
              id: "open-file",
              label: dict.status.ctxOpenFile,
              icon: <ExternalLink size={13} />,
              onClick: () => {
                void api.openInExternalEditor(entry.path).catch(handleError);
              },
            },
          ]
        : []),
      {
        id: "reveal",
        label: dict.common.revealInFinder,
        icon: <FolderOpen size={13} />,
        onClick: () => {
          void api.revealInFileManager(revealPath).catch(handleError);
        },
      },

      { id: "s-core", label: "", separator: true },

      // Group 2: Conflict, Commit, Revert
      ...(conflictedTargets.length > 0
        ? [
            {
              id: "resolve",
              label: dict.status.ctxResolve,
              icon: <ShieldAlert size={13} />,
              onClick: () => setModal({ type: "conflictResolver", paths: conflictedTargets }),
            },
            {
              id: "resolve-quick",
              label: dict.status.ctxResolveQuick,
              icon: <SlidersHorizontal size={13} />,
              onClick: () => setModal({ type: "conflict", paths: conflictedTargets }),
            },
          ]
        : []),
      ...(commitableTargets.length > 0
        ? [
            {
              id: "commit",
              label: dict.status.ctxCommit,
              icon: <CheckCircle2 size={13} />,
              onClick: () => {
                setSelectedPaths(new Set(commitableTargets));
                setModal({ type: "commit" });
              },
            },
          ]
        : []),
      ...(renamePair?.from && renamePair.to
        ? [
            {
              id: "repair-move",
              label: dict.status.ctxRepairMove,
              icon: <GitBranch size={13} />,
              onClick: () =>
                void runWrite(wcPath, "repair-move", dict.loading.adding, async () => {
                  await api.repairMove(wcPath, renamePair.from!, renamePair.to!);
                  notifyForWc(wcPath, dict.toast.moveRepaired, "success");
                }),
            },
          ]
        : []),
      ...(updatableTargets.length > 0
        ? [
            {
              id: "update-selected",
              label: dict.status.ctxUpdate,
              icon: <Download size={13} />,
              onClick: () => void handleUpdate(undefined, updatableTargets),
            },
            {
              id: "update-selected-rev",
              label: dict.status.ctxUpdateToRev,
              icon: <Download size={13} />,
              onClick: async () => {
                const answer = await promptDialog({
                  title: dict.status.ctxUpdateToRev,
                  fields: [
                    { key: "rev", label: dict.common.revision, placeholder: "HEAD", required: true },
                  ],
                });
                if (answer?.rev?.trim()) await handleUpdate(answer.rev.trim(), updatableTargets);
              },
            },
          ]
        : []),
      ...(revertableTargets.length > 0
        ? [
            {
              id: "revert",
              label: dict.status.ctxRevert,
              icon: <RotateCcw size={13} />,
              danger: true,
              onClick: async () => {
                const ok = await confirmDialog({
                  title: dict.status.ctxRevert,
                  message: fmt(dict.status.confirmRevert, { count: revertableTargets.length }),
                  confirmLabel: dict.common.confirm,
                  danger: true,
                });
                if (ok) await handleRevert(wcPath, revertableTargets);
              },
            },
          ]
        : []),
      ...(shelvableTargets.length > 0
        ? [
            {
              id: "shelve",
              label: dict.status.ctxShelve,
              icon: <Archive size={13} />,
              onClick: () => void handleShelve(wcPath, shelvableTargets),
            },
          ]
        : []),

      { id: "s-fs", label: "", separator: true },

      // Group 3: Track / Ignore / Rename / Delete
      ...(unversionedTargets.length > 0
        ? [
            {
              id: "add",
              label: dict.status.ctxAdd,
              icon: <Plus size={13} />,
              onClick: async () => {
                try {
                  await runTrackedOp(
                    { kind: "add", label: dict.loading.adding, wcPath, blocking: true },
                    async () => {
                      await api.add(wcPath, unversionedTargets, false, true);
                      await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
                    }
                  );
                } catch (err) {
                  handleError(err, wcPath);
                }
              },
            },
            {
              id: "trash",
              label: dict.status.ctxTrash,
              icon: <Trash2 size={13} />,
              danger: true,
              onClick: async () => {
                const ok = await confirmDialog({
                  title: dict.status.ctxTrash,
                  message: fmt(dict.status.confirmTrash, { count: unversionedTargets.length }),
                  confirmLabel: dict.status.ctxTrash,
                  danger: true,
                });
                if (!ok) return;
                await runWrite(wcPath, "trash", dict.loading.deleting, () =>
                  api.moveToTrash(wcPath, unversionedTargets)
                );
              },
            },
            ...(unversionedExts.length > 0
              ? [
                  {
                    id: "ignore-ext",
                    label: fmt(dict.status.ctxIgnoreExt, { ext: unversionedExts.join(", ") }),
                    icon: <SlidersHorizontal size={13} />,
                    onClick: () =>
                      void runWrite(wcPath, "ignore", dict.loading.ignoring, async () => {
                        for (const ext of unversionedExts) await api.addToIgnore(wcPath, ext, true);
                        notifyForWc(wcPath, dict.status.ctxIgnoreDone, "success");
                      }),
                  },
                ]
              : []),
            {
              id: "ignore",
              label: dict.status.ctxIgnore,
              icon: <SlidersHorizontal size={13} />,
              onClick: async () => {
                try {
                  await runTrackedOp(
                    { kind: "ignore", label: dict.loading.ignoring, wcPath, blocking: true },
                    async () => {
                      for (const rel of unversionedTargets) {
                        const dirRel = parentDir(rel);
                        const dirFull = dirRel ? joinPath(wcPath, dirRel) : wcPath;
                        const pattern = baseName(rel);
                        if (pattern) {
                          await api.addToIgnore(dirFull, pattern);
                        }
                      }
                      notifyForWc(wcPath, dict.status.ctxIgnoreDone, "success");
                      await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
                    }
                  );
                } catch (err) {
                  handleError(err, wcPath);
                }
              },
            },
          ]
        : []),
      ...(canRename
        ? [
            {
              id: "rename",
              label: dict.status.ctxRename,
              icon: <GitBranch size={13} />,
              onClick: async () => {
                const res = await promptDialog({
                  title: dict.status.ctxRename,
                  fields: [
                    {
                      key: "dst",
                      label: dict.status.renamePrompt,
                      defaultValue: entry.relPath,
                      required: true,
                      monospace: true,
                    },
                  ],
                });
                const dst = res?.dst?.trim();
                if (!dst || dst === entry.relPath) return;
                try {
                  await runTrackedOp(
                    { kind: "rename", label: dict.loading.renaming, wcPath, blocking: true },
                    async () => {
                      await api.move(wcPath, entry.relPath, dst);
                      await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
                    }
                  );
                } catch (err) {
                  handleError(err, wcPath);
                }
              },
            },
          ]
        : []),
      ...(deletableTrackedTargets.length > 0
        ? [
            {
              id: "delete",
              label: dict.status.ctxDelete,
              icon: <Trash2 size={13} />,
              danger: true,
              onClick: async () => {
                const ok = await confirmDialog({
                  title: dict.status.ctxDelete,
                  message: fmt(dict.status.confirmDelete, { count: deletableTrackedTargets.length }),
                  confirmLabel: dict.common.delete,
                  danger: true,
                });
                if (!ok) return;
                try {
                  await runTrackedOp(
                    { kind: "delete", label: dict.loading.deleting, wcPath, blocking: true },
                    async () => {
                      await api.delete(wcPath, deletableTrackedTargets, false, false);
                      await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
                    }
                  );
                } catch (err) {
                  handleError(err, wcPath);
                }
              },
            },
          ]
        : []),
      ...(keepLocalDeletableTargets.length > 0
        ? [
            {
              id: "delete-keep",
              label: dict.status.ctxDeleteKeepLocal,
              icon: <Trash2 size={13} />,
              onClick: async () => {
                try {
                  await runTrackedOp(
                    { kind: "delete", label: dict.loading.deleting, wcPath, blocking: true },
                    async () => {
                      await api.delete(wcPath, keepLocalDeletableTargets, true, false);
                      await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
                    }
                  );
                } catch (err) {
                  handleError(err, wcPath);
                }
              },
            },
          ]
        : []),

      { id: "s-cl", label: "", separator: true },

      // Group 4: Changelist & Lock
      ...(changelistableTargets.length > 0
        ? [
            {
              id: "cl-add",
              label: dict.status.ctxChangelist,
              icon: <Archive size={13} />,
              onClick: async () => {
                const res = await promptDialog({
                  title: dict.status.ctxChangelist,
                  fields: [
                    {
                      key: "name",
                      label: dict.status.changelistPrompt,
                      defaultValue: entry.changelist || "wip",
                      required: true,
                    },
                  ],
                });
                const name = res?.name?.trim();
                if (!name) return;
                try {
                  await runTrackedOp(
                    { kind: "changelist", label: dict.loading.updatingChangelist, wcPath, blocking: true },
                    async () => {
                      await api.changelistAdd(wcPath, name, changelistableTargets);
                      await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
                    }
                  );
                } catch (err) {
                  handleError(err, wcPath);
                }
              },
            },
          ]
        : []),
      ...(inChangelistTargets.length > 0
        ? [
            {
              id: "cl-rm",
              label: dict.status.ctxRemoveChangelist,
              icon: <XCircle size={13} />,
              onClick: async () => {
                try {
                  await runTrackedOp(
                    { kind: "changelist", label: dict.loading.updatingChangelist, wcPath, blocking: true },
                    async () => {
                      await api.changelistRemove(wcPath, inChangelistTargets);
                      await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
                    }
                  );
                } catch (err) {
                  handleError(err, wcPath);
                }
              },
            },
          ]
        : []),
      ...(canLockOrUnlock
        ? [
            isLocked
              ? {
                  id: "unlock",
                  label: dict.status.ctxUnlock,
                  icon: <Unlock size={13} />,
                  onClick: async () => {
                    try {
                      await runTrackedOp(
                        { kind: "unlock", label: dict.loading.unlocking, wcPath, blocking: true },
                        async () => {
                          await api.unlock(wcPath, lockableTargets, false);
                          await refreshWc(wcPath, false, includeAllFiles, { reason: "write" });
                        }
                      );
                    } catch (err) {
                      handleError(err, wcPath);
                    }
                  },
                }
              : {
                  id: "lock",
                  label: dict.status.ctxLock,
                  icon: <Lock size={13} />,
                  onClick: async () => {
                    const res = await promptDialog({
                      title: dict.status.ctxLock,
                      fields: [
                        {
                          key: "msg",
                          label: dict.status.lockPrompt,
                          defaultValue: "",
                        },
                      ],
                    });
                    if (!res) return;
                    await handleLock(wcPath, lockableTargets, res.msg ?? "");
                  },
                },
            ...(!isLocked && entry.repoLockOwner
              ? [
                  {
                    id: "break-lock",
                    label: fmt(dict.status.ctxBreakLock, { user: entry.repoLockOwner }),
                    icon: <Unlock size={13} />,
                    danger: true,
                    onClick: async () => {
                      const ok = await confirmDialog({
                        title: dict.status.breakLockTitle,
                        message: fmt(dict.status.confirmBreakLock, {
                          user: entry.repoLockOwner ?? "",
                          name: entry.name,
                        }),
                        confirmLabel: dict.common.confirm,
                        danger: true,
                      });
                      if (!ok) return;
                      await runWrite(wcPath, "unlock", dict.loading.unlocking, async () => {
                        await api.unlock(wcPath, [entry.relPath], true);
                        remoteStateRef.current.clear(wcPath);
                      });
                    },
                  },
                ]
              : []),
          ]
        : []),

      { id: "s-inspect", label: "", separator: true },

      // Group 5: History, Blame, Properties
      ...(canViewLog
        ? [
            {
              id: "log",
              label: dict.status.ctxLog,
              icon: <History size={13} />,
              onClick: () => {
                setLogTarget(isRoot ? wcPath : joinPath(wcPath, entry.relPath));
                setLogHighlightRev(null);
                setActiveTab("log");
              },
            },
          ]
        : []),
      ...(canViewBlame
        ? [
            {
              id: "blame",
              label: dict.status.ctxBlame,
              icon: <FileCode2 size={13} />,
              onClick: () => {
                setBlameTarget(entry.relPath);
                setActiveTab("blame");
              },
            },
          ]
        : []),
      ...(canViewProps
        ? [
            {
              id: "props",
              label: dict.status.ctxProps,
              icon: <SlidersHorizontal size={13} />,
              onClick: () => {
                setPropsTarget(entry.relPath);
                setActiveTab("properties");
              },
            },
          ]
        : []),

      { id: "s-copy", label: "", separator: true },

      // Group 6: Copy paths
      {
        id: "copy-rel",
        label: dict.status.ctxCopyRelPath,
        icon: <Copy size={13} />,
        onClick: () => {
          void copyText(targets.join("\n"));
        },
      },
      {
        id: "copy-full",
        label: dict.status.ctxCopyFullPath,
        icon: <Copy size={13} />,
        onClick: () => {
          void copyText(targets.map((p) => joinPath(wcPath, p)).join("\n"));
        },
      },
    ];

    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const GROUP_COLORS = ["blue", "indigo", "emerald", "amber", "rose", "cyan"] as const;

  const handleSetWcLabel = async (wc: WorkingCopyBookmark) => {
    const res = await promptDialog({
      title: dict.sidebar.labelPromptTitle,
      message: wc.path,
      fields: [
        {
          key: "label",
          label: fmt(dict.sidebar.labelPromptHint, { defaultName: wc.name }),
          defaultValue: wc.label ?? "",
          placeholder: dict.sidebar.labelPlaceholder,
        },
      ],
      confirmLabel: dict.common.save,
    });
    if (!res) return;
    const trimmed = (res.label ?? "").trim();
    try {
      const updated = await api.setWorkingCopyLabel(wc.id, trimmed || null);
      setConfig(updated);
      notify(trimmed ? dict.toast.labelUpdated : dict.toast.labelReset, "success");
    } catch (err) {
      handleError(err);
    }
  };

  const handleResetWcLabel = async (wc: WorkingCopyBookmark) => {
    try {
      const updated = await api.setWorkingCopyLabel(wc.id, null);
      setConfig(updated);
      notify(dict.toast.labelReset, "info");
    } catch (err) {
      handleError(err);
    }
  };

  const handleSetRepoLabel = async (repo: RepoBookmark) => {
    const res = await promptDialog({
      title: dict.sidebar.labelPromptTitle,
      message: repo.url,
      fields: [
        {
          key: "label",
          label: fmt(dict.sidebar.labelPromptHint, { defaultName: repo.name }),
          defaultValue: repo.label ?? "",
          placeholder: dict.sidebar.labelPlaceholder,
        },
      ],
      confirmLabel: dict.common.save,
    });
    if (!res) return;
    const trimmed = (res.label ?? "").trim();
    try {
      const updated = await api.setRepositoryLabel(repo.id, trimmed || null);
      setConfig(updated);
      notify(trimmed ? dict.toast.labelUpdated : dict.toast.labelReset, "success");
    } catch (err) {
      handleError(err);
    }
  };

  const handleResetRepoLabel = async (repo: RepoBookmark) => {
    try {
      const updated = await api.setRepositoryLabel(repo.id, null);
      setConfig(updated);
      notify(dict.toast.labelReset, "info");
    } catch (err) {
      handleError(err);
    }
  };

  const handleCreateGroup = async (scope: "wc" | "repo", assignItemId?: string) => {
    const res = await promptDialog({
      title: dict.sidebar.newGroup,
      fields: [
        {
          key: "name",
          label: dict.sidebar.groupNamePrompt,
          placeholder: dict.sidebar.groupNamePlaceholder,
          required: true,
        },
      ],
      confirmLabel: dict.common.confirm,
    });
    const name = res?.name?.trim();
    if (!name) return;
    const existingCount = (config?.groups ?? []).filter((g) => g.scope === scope).length;
    const color = GROUP_COLORS[existingCount % GROUP_COLORS.length];
    const group: BookmarkGroup = {
      id: `grp-${crypto.randomUUID()}`,
      name,
      scope,
      collapsed: false,
      color,
    };
    try {
      let updated = await api.upsertBookmarkGroup(group);
      if (assignItemId) {
        updated =
          scope === "wc"
            ? await api.setWorkingCopyGroup(assignItemId, group.id)
            : await api.setRepositoryGroup(assignItemId, group.id);
      }
      setConfig(updated);
      notify(assignItemId ? dict.toast.movedToGroup : dict.toast.groupCreated, "success");
    } catch (err) {
      handleError(err);
    }
  };

  const handleRenameGroup = async (group: BookmarkGroup) => {
    const res = await promptDialog({
      title: dict.sidebar.renameGroup,
      fields: [
        {
          key: "name",
          label: dict.sidebar.groupNamePrompt,
          defaultValue: group.name,
          placeholder: dict.sidebar.groupNamePlaceholder,
          required: true,
        },
      ],
      confirmLabel: dict.common.save,
    });
    const name = res?.name?.trim();
    if (!name || name === group.name) return;
    try {
      const updated = await api.upsertBookmarkGroup({ ...group, name });
      setConfig(updated);
      notify(dict.toast.groupRenamed, "success");
    } catch (err) {
      handleError(err);
    }
  };

  const handleToggleGroupCollapsed = async (group: BookmarkGroup) => {
    try {
      const updated = await api.upsertBookmarkGroup({
        ...group,
        collapsed: !group.collapsed,
      });
      setConfig(updated);
    } catch (err) {
      handleError(err);
    }
  };

  const handleDeleteGroup = async (group: BookmarkGroup) => {
    const ok = await confirmDialog({
      title: dict.sidebar.confirmDeleteGroupTitle,
      message: fmt(dict.sidebar.confirmDeleteGroup, { name: group.name }),
      confirmLabel: dict.sidebar.deleteGroup,
      danger: true,
    });
    if (!ok) return;
    try {
      const updated = await api.removeBookmarkGroup(group.id);
      setConfig(updated);
      notify(dict.toast.groupDeleted, "info");
    } catch (err) {
      handleError(err);
    }
  };

  const handleMoveWcToGroup = async (wc: WorkingCopyBookmark, groupId: string | null) => {
    try {
      const updated = await api.setWorkingCopyGroup(wc.id, groupId);
      setConfig(updated);
      notify(dict.toast.movedToGroup, "success");
    } catch (err) {
      handleError(err);
    }
  };

  const handleMoveRepoToGroup = async (repo: RepoBookmark, groupId: string | null) => {
    try {
      const updated = await api.setRepositoryGroup(repo.id, groupId);
      setConfig(updated);
      notify(dict.toast.movedToGroup, "success");
    } catch (err) {
      handleError(err);
    }
  };

  const openGroupContextMenu = (e: React.MouseEvent, group: BookmarkGroup) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          id: "rename-group",
          label: dict.sidebar.renameGroup,
          icon: <Pencil size={13} />,
          onClick: () => void handleRenameGroup(group),
        },
        {
          id: "new-group",
          label: dict.sidebar.newGroup,
          icon: <Folders size={13} />,
          onClick: () => void handleCreateGroup(group.scope),
        },
        { id: "sep-del", label: "", separator: true },
        {
          id: "delete-group",
          label: dict.sidebar.deleteGroup,
          icon: <Trash2 size={13} />,
          danger: true,
          onClick: () => void handleDeleteGroup(group),
        },
      ],
    });
  };

  const handleRemoveWc = async (wc: WorkingCopyBookmark) => {
    const ok = await confirmDialog({
      title: dict.sidebar.confirmRemoveWcTitle,
      message: fmt(dict.sidebar.confirmRemoveWc, { name: wc.label?.trim() || wc.name }),
      confirmLabel: dict.sidebar.removeFromList,
      danger: true,
    });
    if (!ok) return;
    try {
      const updated = await api.removeWorkingCopy(wc.id);
      wcCache.purgeWc(wc.path);
      void api.unwatchWorkingCopy(wc.path).catch(() => {});
      setConfig(updated);
      setWcChangeCounts((prev) => {
        const next = { ...prev };
        delete next[wc.path];
        return next;
      });
      if (activeWcPath === wc.path) {
        const nextWcPath = updated.workingCopies[0]?.path ?? null;
        setActiveWcPath(nextWcPath);
        setActiveWcInfo(null);
        setStatusEntries([]);
        setHasCachedStatus(false);
        setFocusedEntry(null);
        setSelectedPaths(new Set());
        setDiff(null);
        setImageDiff(null);
        setBlameTarget("");
        setPropsTarget("");
        setLogHighlightRev(null);
        if (!nextWcPath) {
          if (updated.repositories.length > 0 && activeRepoUrl) {
            setActiveTab("repo");
          } else {
            setLogTarget("");
            setActiveTab("status");
          }
        } else {
          setActiveRepoUrl(null);
          setActiveTab("status");
        }
      }
      notify(dict.toast.wcRemoved, "info");
    } catch (err) {
      handleError(err);
    }
  };

  const handleRemoveRepo = async (repo: RepoBookmark) => {
    const ok = await confirmDialog({
      title: dict.sidebar.confirmRemoveRepoTitle,
      message: fmt(dict.sidebar.confirmRemoveRepo, { name: repo.label?.trim() || repo.name }),
      confirmLabel: dict.sidebar.removeFromList,
      danger: true,
    });
    if (!ok) return;
    try {
      const updated = await api.removeRepository(repo.id);
      setConfig(updated);
      if (activeRepoUrl === repo.url) {
        const nextRepoUrl = updated.repositories[0]?.url ?? null;
        setActiveRepoUrl(nextRepoUrl);
        setLogHighlightRev(null);
        if (!activeWcPath) {
          if (nextRepoUrl) {
            setLogTarget(nextRepoUrl);
            setActiveTab("repo");
          } else if (updated.workingCopies.length > 0) {
            setActiveWcPath(updated.workingCopies[0].path);
            setActiveTab("status");
          } else {
            setLogTarget("");
            setActiveTab("status");
          }
        }
      }
      notify(dict.toast.repoRemoved, "info");
    } catch (err) {
      handleError(err);
    }
  };

  const openWcContextMenu = (e: React.MouseEvent, wc: WorkingCopyBookmark) => {
    e.preventDefault();
    e.stopPropagation();
    const wcGroups = (config?.groups ?? []).filter((g) => g.scope === "wc");
    const hasCustomLabel = Boolean(wc.label?.trim());
    const groupItems: ContextMenuItem[] = [
      { id: "grp-hdr", label: dict.sidebar.moveToGroup, header: true },
      ...wcGroups.map((g) => ({
        id: `move-grp-${g.id}`,
        label: g.name,
        checked: wc.groupId === g.id,
        icon: (
          <span
            className="sidebar-group-dot"
            style={{ background: groupDotColor(g.color) }}
          />
        ),
        onClick: () => void handleMoveWcToGroup(wc, g.id),
      })),
      ...(wc.groupId
        ? [
            {
              id: "move-ungrouped",
              label: dict.sidebar.removeFromGroup,
              icon: <FolderInput size={13} />,
              onClick: () => void handleMoveWcToGroup(wc, null),
            },
          ]
        : []),
      {
        id: "new-grp-move",
        label: dict.sidebar.newGroupAndMove,
        icon: <Plus size={13} />,
        onClick: () => void handleCreateGroup("wc", wc.id),
      },
    ];

    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          id: "set-label",
          label: dict.sidebar.setLabel,
          icon: <Tag size={13} />,
          onClick: () => void handleSetWcLabel(wc),
        },
        ...(hasCustomLabel
          ? [
              {
                id: "reset-label",
                label: dict.sidebar.resetLabel,
                icon: <RotateCcw size={13} />,
                onClick: () => void handleResetWcLabel(wc),
              },
            ]
          : []),
        { id: "sep-grp", label: "", separator: true },
        ...groupItems,
        { id: "sep-ops", label: "", separator: true },
        {
          id: "reveal",
          label: dict.common.revealInFinder,
          icon: <FolderOpen size={13} />,
          onClick: () => void api.revealInFileManager(wc.path).catch(handleError),
        },
        {
          id: "terminal",
          label: dict.common.openInTerminal,
          icon: <Terminal size={13} />,
          onClick: () => void api.openInTerminal(wc.path).catch(handleError),
        },
        {
          id: "refresh",
          label: dict.common.refresh,
          icon: <RefreshCw size={13} />,
          onClick: () => {
            wcCache.markWcDirty(wc.path, {
              includeLog: true,
              includeProps: true,
              includeDiskStats: true,
            });
            setActiveRepoUrl(null);
            if (activeWcPath === wc.path) {
              void refreshWc(wc.path, false, includeAllFiles, { reason: "manual" });
            } else {
              setActiveWcPath(wc.path);
            }
          },
        },
        { id: "sep-rem", label: "", separator: true },
        {
          id: "remove",
          label: dict.sidebar.removeFromList,
          icon: <Trash2 size={13} />,
          danger: true,
          onClick: () => void handleRemoveWc(wc),
        },
      ],
    });
  };

  const openRepoContextMenu = (e: React.MouseEvent, repo: RepoBookmark) => {
    e.preventDefault();
    e.stopPropagation();
    const repoGroups = (config?.groups ?? []).filter((g) => g.scope === "repo");
    const hasCustomLabel = Boolean(repo.label?.trim());
    const groupItems: ContextMenuItem[] = [
      { id: "grp-hdr", label: dict.sidebar.moveToGroup, header: true },
      ...repoGroups.map((g) => ({
        id: `move-grp-${g.id}`,
        label: g.name,
        checked: repo.groupId === g.id,
        icon: (
          <span
            className="sidebar-group-dot"
            style={{ background: groupDotColor(g.color) }}
          />
        ),
        onClick: () => void handleMoveRepoToGroup(repo, g.id),
      })),
      ...(repo.groupId
        ? [
            {
              id: "move-ungrouped",
              label: dict.sidebar.removeFromGroup,
              icon: <FolderInput size={13} />,
              onClick: () => void handleMoveRepoToGroup(repo, null),
            },
          ]
        : []),
      {
        id: "new-grp-move",
        label: dict.sidebar.newGroupAndMove,
        icon: <Plus size={13} />,
        onClick: () => void handleCreateGroup("repo", repo.id),
      },
    ];

    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          id: "open",
          label: dict.common.open,
          icon: <Server size={13} />,
          onClick: () => {
            setActiveWcPath(null);
            setActiveRepoUrl(repo.url);
            setActiveTab("repo");
          },
        },
        {
          id: "checkout",
          label: dict.repo.checkout,
          icon: <Download size={13} />,
          onClick: () => setModal({ type: "checkout", initialUrl: repo.url }),
        },
        { id: "sep-lbl", label: "", separator: true },
        {
          id: "set-label",
          label: dict.sidebar.setLabel,
          icon: <Tag size={13} />,
          onClick: () => void handleSetRepoLabel(repo),
        },
        ...(hasCustomLabel
          ? [
              {
                id: "reset-label",
                label: dict.sidebar.resetLabel,
                icon: <RotateCcw size={13} />,
                onClick: () => void handleResetRepoLabel(repo),
              },
            ]
          : []),
        { id: "sep-grp", label: "", separator: true },
        ...groupItems,
        { id: "sep-rem", label: "", separator: true },
        {
          id: "remove",
          label: dict.sidebar.removeFromList,
          icon: <Trash2 size={13} />,
          danger: true,
          onClick: () => void handleRemoveRepo(repo),
        },
      ],
    });
  };

  const startSidebarDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (me: MouseEvent) => {
      setSidebarWidth(Math.max(190, Math.min(380, startW + me.clientX - startX)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startActivityDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = activityHeight;
    const onMove = (me: MouseEvent) => {
      setActivityHeight(Math.max(110, Math.min(480, startH - (me.clientY - startY))));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const tabs: Array<{ id: ActiveTab; label: string; icon: React.ReactNode }> = [
    { id: "status", label: dict.tabs.status, icon: <FileDiff size={13} /> },
    { id: "log", label: dict.tabs.log, icon: <History size={13} /> },
    { id: "blame", label: dict.tabs.blame, icon: <FileCode2 size={13} /> },
    { id: "repo", label: dict.tabs.repo, icon: <Server size={13} /> },
    { id: "properties", label: dict.tabs.properties, icon: <SlidersHorizontal size={13} /> },
    { id: "shelves", label: dict.tabs.shelves, icon: <Archive size={13} /> },
    { id: "info", label: dict.tabs.info, icon: <Info size={13} /> },
  ];

  const activeWcBookmark = useMemo(
    () => config?.workingCopies.find((w) => w.path === activeWcPath) ?? null,
    [config, activeWcPath]
  );

  // Attribute active operation label to its owning WC when viewing a different WC
  const titlebarOpLabel = useMemo(() => {
    if (!primaryOp) return null;
    if (primaryOp.wcPath && primaryOp.wcPath !== activeWcPath && primaryOp.wcName) {
      return `${primaryOp.wcName} · ${primaryOp.label}`;
    }
    return primaryOp.label;
  }, [primaryOp, activeWcPath]);

  const drawerOpLabel = useMemo(() => {
    if (!primaryOp) return null;
    if (primaryOp.wcName) {
      return `${primaryOp.wcName} · ${primaryOp.label}`;
    }
    return primaryOp.label;
  }, [primaryOp]);

  // Only spin toolbar action buttons when the op actually targets the currently active WC
  const titlebarOpKind =
    primaryOp && (!primaryOp.wcPath || primaryOp.wcPath === activeWcPath)
      ? primaryOp.kind
      : null;

  // Always prefer the active working copy's exact full URL (including branch/subdir)
  // over repository root so path-restricted authz rules never cause false 403/auth errors.
  const repoBrowserInitialUrl =
    activeWcInfo?.url || activeWcBookmark?.url || activeWcInfo?.repoRoot || "";

  const statusDiffOpenSideConfig: DiffSideOpenConfig | null = useMemo(() => {
    if (!activeWcPath || !focusedEntry || focusedEntry.isDir) return null;
    const leftAvailable =
      focusedEntry.itemStatus !== "added" &&
      focusedEntry.itemStatus !== "unversioned" &&
      focusedEntry.itemStatus !== "ignored";
    const rightAvailable =
      focusedEntry.itemStatus !== "deleted" && focusedEntry.itemStatus !== "missing";
    const fullTarget = joinPath(activeWcPath, focusedEntry.relPath);
    const relPath = focusedEntry.relPath;

    let baseRevNum: number | null = null;
    if (leftAvailable) {
      if (focusedEntry.revision != null && focusedEntry.revision > 0) {
        baseRevNum = focusedEntry.revision;
      } else {
        const oldHeader = diff?.files?.[0]?.oldHeader ?? "";
        const m = oldHeader.match(/\(revision\s+(\d+)\)/i);
        if (m) {
          baseRevNum = Number(m[1]);
        } else if (activeWcInfo?.revision && activeWcInfo.revision > 0) {
          baseRevNum = activeWcInfo.revision;
        }
      }
    }
    const leftRevBadge = baseRevNum != null ? `r${baseRevNum}` : null;
    const leftRevTooltip =
      baseRevNum != null
        ? focusedEntry.commitRev && focusedEntry.commitRev !== baseRevNum
          ? `BASE: r${baseRevNum} · Last Changed: r${focusedEntry.commitRev}`
          : `BASE: r${baseRevNum}`
        : null;

    return {
      leftLabel: dict.diff.oldSide,
      rightLabel: dict.diff.newSide,
      leftRevBadge,
      leftRevTooltip,
      leftAvailable,
      rightAvailable,
      leftReadOnly: true,
      rightReadOnly: false,
      externalEditor: config?.settings.externalEditor,
      onOpenSide: async (side, mode) => {
        try {
          await openDiffSideInExternalApp(
            {
              wcPath: activeWcPath,
              target: fullTarget,
              relPath,
              revision: side === "left" ? "BASE" : null,
            },
            mode,
            { platform, pickerTitle: dict.diff.openWithPickerTitle }
          );
        } catch (err) {
          handleError(err, activeWcPath);
        }
      },
    };
  }, [
    activeWcPath,
    activeWcInfo?.revision,
    focusedEntry,
    diff,
    config?.settings.externalEditor,
    dict.diff.oldSide,
    dict.diff.newSide,
    dict.diff.openWithPickerTitle,
    platform,
    handleError,
  ]);

  return (
    <div className="app-shell">
      <Titlebar
        dict={dict}
        isMac={platform === "macos"}
        activeWcInfo={activeWcInfo}
        activeWcPath={activeWcPath}
        activeWcLabel={activeWcBookmark?.label ?? null}
        activeWcFallbackUrl={activeWcBookmark?.url ?? null}
        activeWcFallbackFormat={activeWcBookmark?.wcFormat ?? null}
        activeWcFallbackPristine={activeWcBookmark?.storePristine ?? null}
        modifiedCount={modifiedCount}
        incomingCount={incomingCount}
        runningCount={activeTasks.size}
        busy={busy}
        activeOpKind={titlebarOpKind}
        activeOpLabel={titlebarOpLabel}
        activityOpen={activityOpen}
        sidebarOpen={sidebarOpen}
        lang={lang}
        theme={theme}
        onRefresh={() => activeWcPath && void refreshWc(activeWcPath, false, includeAllFiles)}
        onCheckUpdates={() => activeWcPath && void refreshWc(activeWcPath, true, includeAllFiles)}
        onUpdate={() => void handleUpdate()}
        onCommit={() => setModal({ type: "commit" })}
        onBranchTag={() =>
          activeWcInfo && setModal({ type: "branchTag", sourceUrl: activeWcInfo.url })
        }
        onMerge={() => setModal({ type: "merge" })}
        onSwitch={() => setModal({ type: "switch" })}
        onCompareRevs={() => {
          if (!activeWcPath) return;
          openRevisionCompare({
            target: activeWcPath,
            wcPath: activeWcPath,
            scopeLabel: activeWcBookmark?.label?.trim() || baseName(activeWcPath),
            initialLeftRev: "BASE",
            initialRightRev: "HEAD",
          });
        }}
        onCleanup={() => setModal({ type: "cleanup", tab: "cleanup" })}
        onToggleActivity={() => setActivityOpen((v) => !v)}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onToggleLang={toggleLang}
        onCycleTheme={cycleTheme}
        onOpenSettings={() => setModal({ type: "settings" })}
      />

      <div className="workspace-body">
        {sidebarOpen && (
        <Sidebar
          dict={dict}
          width={sidebarWidth}
          workingCopies={config?.workingCopies ?? []}
          repositories={config?.repositories ?? []}
          groups={config?.groups ?? []}
          activeWcPath={activeWcPath}
          activeRepoUrl={activeRepoUrl}
          wcChangeCounts={wcChangeCounts}
          svnVersion={svnVersion}
          onSelectWc={(wc) => {
            setActiveRepoUrl(null);
            setActiveWcPath(wc.path);
            setActiveTab("status");
          }}
          onSelectRepo={(repo) => {
            setActiveWcPath(null);
            setActiveRepoUrl(repo.url);
            setActiveTab("repo");
          }}
          onRemoveWc={(wc) => void handleRemoveWc(wc)}
          onRemoveRepo={(repo) => void handleRemoveRepo(repo)}
          onCreateGroup={(scope) => void handleCreateGroup(scope)}
          onToggleGroupCollapsed={(group) => void handleToggleGroupCollapsed(group)}
          onGroupContextMenu={openGroupContextMenu}
          onCheckout={() => setModal({ type: "checkout" })}
          onOpenExistingWc={() => void handleOpenExistingWc()}
          onCreateLocalRepo={() => void handleCreateLocalRepo()}
          onAddRepo={() => handleAddRepo()}
          onOpenSettings={() => setModal({ type: "settings" })}
          onWcContextMenu={openWcContextMenu}
          onRepoContextMenu={openRepoContextMenu}
        />
        )}

        {sidebarOpen && <div className="splitter-v" onMouseDown={startSidebarDrag} />}

        <main className="main-panel">
          {!activeWcPath && !activeRepoUrl ? (
            <WelcomeView
              dict={dict}
              svnVersion={svnVersion}
              onCheckout={() => setModal({ type: "checkout" })}
              onOpenExisting={() => void handleOpenExistingWc()}
              onBrowseRepo={() => handleAddRepo()}
              onCreateDemoRepo={() => void handleCreateLocalRepo()}
              onOpenSettings={() => setModal({ type: "settings" })}
            />
          ) : !activeWcPath && activeRepoUrl ? (
            <>
              <div className="tabbar">
                <div className="tabs-group">
                  <button
                    className={`view-tab ${activeTab === "repo" ? "active" : ""}`}
                    onClick={() => setActiveTab("repo")}
                  >
                    <Server size={13} />
                    {dict.tabs.repo}
                  </button>
                  <button
                    className={`view-tab ${activeTab === "log" ? "active" : ""}`}
                    onClick={() => {
                      setLogTarget(activeRepoUrl);
                      setActiveTab("log");
                    }}
                  >
                    <History size={13} />
                    {dict.tabs.log}
                  </button>
                </div>
              </div>
              {activeTab === "log" ? (
                <LogView
                  dict={dict}
                  target={logTarget || activeRepoUrl}
                  highlightRev={logHighlightRev}
                  showFullFile={showFullFile}
                  onToggleShowFullFile={toggleDiffShowFullFile}
                  platform={platform}
                  externalEditor={config?.settings.externalEditor}
                  onOpenRevisionCompare={(leftRev, rightRev) => {
                    const t = logTarget || activeRepoUrl;
                    openRevisionCompare({
                      target: t,
                      wcPath: null,
                      scopeLabel: t,
                      initialLeftRev: leftRev,
                      initialRightRev: rightRev,
                    });
                  }}
                  onBranchFromRev={(rev) =>
                    setModal({ type: "branchTag", sourceUrl: logTarget || activeRepoUrl, revision: String(rev) })
                  }
                  onExportRev={(rev) =>
                    setModal({ type: "export", source: logTarget || activeRepoUrl, revision: String(rev) })
                  }
                  onError={handleError}
                />
              ) : (
                <RepoBrowser
                  dict={dict}
                  initialUrl={activeRepoUrl}
                  onCompareRevisions={(opts) => {
                    if (opts.isFile) {
                      openCompareRevision(opts.relPath || baseName(opts.target), {
                        wcPathOverride: "",
                        repoTargetUrl: opts.target,
                        initialRevision: opts.initialLeftRev ?? "PREV",
                        initialRightRevision: opts.initialRightRev ?? "HEAD",
                      });
                    } else {
                      openRevisionCompare({
                        target: opts.target,
                        wcPath: null,
                        scopeLabel: opts.target,
                        initialLeftRev: opts.initialLeftRev ?? "PREV",
                        initialRightRev: opts.initialRightRev ?? "HEAD",
                      });
                    }
                  }}
                  onCheckoutUrl={(url) => setModal({ type: "checkout", initialUrl: url })}
                  onExportUrl={(url) => setModal({ type: "export", source: url })}
                  onBranchUrl={(url) => setModal({ type: "branchTag", sourceUrl: url })}
                  onViewLogUrl={(url) => {
                    setLogTarget(url);
                    setActiveTab("log");
                  }}
                  onNotify={notify}
                  onError={handleError}
                />
              )}
            </>
          ) : (
            <>
              <div className="tabbar">
                <div className="tabs-group">
                  {tabs.map((t) => (
                    <button
                      key={t.id}
                      className={`view-tab ${activeTab === t.id ? "active" : ""}`}
                      onClick={() => {
                        if (t.id === "log" && activeWcPath) setLogTarget(activeWcPath);
                        setActiveTab(t.id);
                      }}
                    >
                      {t.icon}
                      <span>{t.label}</span>
                      {t.id === "status" && modifiedCount > 0 && (
                        <span className="badge-count warn">{modifiedCount}</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>

              {activeTab === "status" && (
                <StatusView
                  dict={dict}
                  entries={statusEntries}
                  loading={statusLoading}
                  hasCachedData={hasCachedStatus}
                  includeAll={includeAllFiles}
                  onToggleIncludeAll={() => {
                    const next = !includeAllFiles;
                    setIncludeAllFiles(next);
                    if (activeWcPath) {
                      const cached = wcCache.getWcSnapshot(activeWcPath, next);
                      if (cached) {
                        setStatusEntries(cached.entries);
                        setHasCachedStatus(true);
                        void refreshWc(activeWcPath, false, next, {
                          background: true,
                          reason: "toggle-all",
                          cacheHit: true,
                        });
                      } else {
                        setHasCachedStatus(false);
                        void refreshWc(activeWcPath, false, next, {
                          background: false,
                          reason: "toggle-all",
                          cacheHit: false,
                        });
                      }
                    }
                  }}
                  selectedPaths={selectedPaths}
                  onSelectPaths={setSelectedPaths}
                  focusedPath={focusedEntry?.relPath ?? null}
                  onFocusPath={(entry) => {
                    setFocusedEntry(entry);
                    if (activeWcPath) void loadDiffForEntry(activeWcPath, entry);
                  }}
                  diff={diff}
                  imageDiff={imageDiff}
                  diffLoading={diffLoading}
                  ignoreWhitespace={ignoreWs}
                  onToggleIgnoreWhitespace={() => {
                    const next = !ignoreWs;
                    setIgnoreWs(next);
                    if (activeWcPath && focusedEntry) {
                      void loadDiffForEntry(activeWcPath, focusedEntry, next, showFullFile);
                    }
                  }}
                  showFullFile={showFullFile}
                  onToggleShowFullFile={toggleDiffShowFullFile}
                  diffOpenSideConfig={statusDiffOpenSideConfig}
                  pristineOnDemand={activeWcInfo?.storePristine === false}
                  onRowContextMenu={openStatusContextMenu}
                  onQuickCommit={handleQuickCommit}
                  onDoubleClickFile={(entry) => {
                    void api.openInExternalEditor(entry.path);
                  }}
                  onCompareWithRevision={(entry) => {
                    openCompareRevision(entry.relPath, { itemStatus: entry.itemStatus });
                  }}
                  onResolveConflict={(entry) => {
                    setModal({ type: "conflictResolver", paths: [entry.relPath] });
                  }}
                />
              )}

              {activeTab === "log" && activeWcPath && (
                <LogView
                  dict={dict}
                  target={logTarget || activeWcPath}
                  wcPath={activeWcPath}
                  repoRoot={activeWcInfo?.repoRoot}
                  highlightRev={logHighlightRev}
                  canCompareWithWc={Boolean(activeWcPath && activeWcInfo)}
                  showFullFile={showFullFile}
                  onToggleShowFullFile={toggleDiffShowFullFile}
                  platform={platform}
                  externalEditor={config?.settings.externalEditor}
                  onComparePathWithWc={(logPath, rev) => {
                    const mapped = mapRepoPathToWcRelPath(logPath.path);
                    if (!mapped) {
                      notify(dict.compare.outsideWcWarn, "warn");
                      return;
                    }
                    openCompareRevision(mapped.relPath, {
                      initialRevision: String(rev),
                      repoTargetUrl: mapped.repoTargetUrl,
                    });
                  }}
                  onOpenRevisionCompare={(leftRev, rightRev) => {
                    const t = logTarget || activeWcPath;
                    const scope =
                      t === activeWcPath
                        ? activeWcBookmark?.label?.trim() || baseName(activeWcPath)
                        : t;
                    openRevisionCompare({
                      target: t,
                      wcPath: activeWcPath,
                      scopeLabel: scope,
                      initialLeftRev: leftRev,
                      initialRightRev: rightRev,
                    });
                  }}
                  onPathContextMenu={openLogPathContextMenu}
                  onUpdateToRev={(rev) => void handleUpdate(String(rev))}
                  onRevertToRev={
                    isRepoUrl(logTarget) ? undefined : (rev) => void handleRevertToRev(logTarget || activeWcPath, rev)
                  }
                  onReverseMerge={(rev) =>
                    setModal({
                      type: "merge",
                      sourceUrl: isRepoUrl(logTarget) ? logTarget : undefined,
                      initialRevRange: String(rev),
                      reverse: true,
                    })
                  }
                  onMergeRev={
                    isRepoUrl(logTarget) && activeWcInfo && !sameUrl(logTarget, activeWcInfo.url)
                      ? (rev) =>
                          setModal({ type: "merge", sourceUrl: logTarget, initialRevRange: String(rev) })
                      : undefined
                  }
                  onBranchFromRev={(rev) =>
                    activeWcInfo &&
                    setModal({ type: "branchTag", sourceUrl: activeWcInfo.url, revision: String(rev) })
                  }
                  onExportRev={(rev) =>
                    activeWcInfo &&
                    setModal({ type: "export", source: activeWcInfo.url, revision: String(rev) })
                  }
                  onError={handleError}
                />
              )}

              {activeTab === "blame" && (
                <BlameView
                  dict={dict}
                  wcPath={activeWcPath}
                  initialTarget={blameTarget}
                  onJumpToRev={(rev) => {
                    if (activeWcPath) setLogTarget(activeWcPath);
                    setLogHighlightRev(rev);
                    setActiveTab("log");
                  }}
                  onCompareWithRevision={(relPath, rev) => {
                    openCompareRevision(relPath, { initialRevision: rev ?? null });
                  }}
                  onError={handleError}
                />
              )}

              {activeTab === "repo" && (
                <RepoBrowser
                  dict={dict}
                  initialUrl={repoBrowserInitialUrl}
                  onMergeUrl={(url) => setModal({ type: "merge", sourceUrl: url })}
                  activeWcUrl={activeWcPath ? activeWcInfo?.url ?? null : null}
                  onCompareWithWc={(relPath, fullUrl, rev) => {
                    openCompareRevision(relPath, {
                      initialRevision: rev,
                      repoTargetUrl: fullUrl,
                    });
                  }}
                  onCompareRevisions={(opts) => {
                    if (opts.isFile) {
                      const wcUrlBase = activeWcInfo?.url?.trim().replace(/\/+$/, "");
                      const inActiveWc = Boolean(
                        activeWcPath && wcUrlBase && opts.target.startsWith(`${wcUrlBase}/`)
                      );
                      openCompareRevision(opts.relPath || baseName(opts.target), {
                        wcPathOverride: inActiveWc ? activeWcPath : "",
                        repoTargetUrl: opts.target,
                        initialRevision: opts.initialLeftRev ?? "PREV",
                        initialRightRevision: opts.initialRightRev ?? "HEAD",
                      });
                    } else {
                      openRevisionCompare({
                        target: opts.target,
                        wcPath: activeWcPath,
                        scopeLabel: opts.target,
                        initialLeftRev: opts.initialLeftRev ?? "PREV",
                        initialRightRev: opts.initialRightRev ?? "HEAD",
                      });
                    }
                  }}
                  onCheckoutUrl={(url) => setModal({ type: "checkout", initialUrl: url })}
                  onExportUrl={(url) => setModal({ type: "export", source: url })}
                  onBranchUrl={(url) => setModal({ type: "branchTag", sourceUrl: url })}
                  onViewLogUrl={(url) => {
                    setLogTarget(url);
                    setActiveTab("log");
                  }}
                  onNotify={notify}
                  onError={handleError}
                />
              )}

              {activeTab === "properties" && activeWcPath && (
                <PropertiesView
                  dict={dict}
                  wcPath={activeWcPath}
                  initialRelPath={propsTarget}
                  onPropsChanged={() => {
                    void refreshWc(activeWcPath, false, includeAllFiles, {
                      background: true,
                      reason: "write",
                      invalidate: { includeProps: true },
                    });
                  }}
                  onNotify={notify}
                  onError={handleError}
                />
              )}

              {activeTab === "shelves" && activeWcPath && (
                <ShelvesView
                  dict={dict}
                  wcPath={activeWcPath}
                  onChanged={() =>
                    void refreshWc(activeWcPath, false, includeAllFiles, {
                      reason: "write",
                      invalidate: { includeProps: true, includeDiskStats: true },
                    })
                  }
                  onNotify={notify}
                  onError={handleError}
                />
              )}

              {activeTab === "info" && activeWcPath && (
                <WcInfoView
                  dict={dict}
                  wcPath={activeWcPath}
                  info={activeWcInfo}
                  onRefresh={() => void refreshWc(activeWcPath, false, includeAllFiles)}
                  onOpenUpgrade={() => setModal({ type: "cleanup", tab: "upgrade" })}
                  onOpenCleanup={() => setModal({ type: "cleanup", tab: "cleanup" })}
                  onOpenRelocate={() => setModal({ type: "relocate" })}
                  onOpenCreatePatch={() => setModal({ type: "create-patch" })}
                  onOpenApplyPatch={() => setModal({ type: "apply-patch" })}
                  onOpenExport={() => setModal({ type: "export", source: activeWcPath })}
                  onError={handleError}
                />
              )}
            </>
          )}

          {/* WC-scoped progress overlay (covers active WC content only, leaving Sidebar & Titlebar interactive for switching WCs) */}
          {!globalBlockingOp && scopedBlockingOp && !modal && !authModal && !dialogModal && (
            <GlobalProgressOverlay
              dict={dict}
              label={scopedBlockingOp.label}
              wcName={scopedBlockingOp.wcName}
              detail={latestActivityLine}
              startedAt={scopedBlockingOp.startedAt}
              cancellable={Boolean(scopedBlockingOp.taskId)}
              scoped
              bottomOffset={activityOpen ? activityHeight : 0}
              onCancel={
                scopedBlockingOp.taskId
                  ? () => void api.cancelTask(scopedBlockingOp.taskId!)
                  : undefined
              }
              onShowConsole={() => setActivityOpen(true)}
            />
          )}
        </main>
      </div>

      {activityOpen && (
        <div className={`activity-drawer-layer ${activityElevated ? "elevated" : ""}`}>
          <div className="splitter-h" onMouseDown={startActivityDrag} />
          <ActivityDrawer
            dict={dict}
            height={activityHeight}
            events={activityEvents}
            activeTaskIds={Array.from(activeTasks)}
            activeOpLabel={drawerOpLabel}
            onClear={() => setActivityEvents([])}
            onCancelTask={(id) => void api.cancelTask(id)}
            onClose={() => setActivityOpen(false)}
          />
        </div>
      )}

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* Workspace-wide progress overlay (for non-WC ops like opening a WC or creating a local repo) */}
      {globalBlockingOp && !modal && !authModal && !dialogModal && (
        <GlobalProgressOverlay
          dict={dict}
          label={globalBlockingOp.label}
          wcName={globalBlockingOp.wcName}
          detail={latestActivityLine}
          startedAt={globalBlockingOp.startedAt}
          cancellable={Boolean(globalBlockingOp.taskId)}
          bottomOffset={activityOpen ? activityHeight : 0}
          onCancel={
            globalBlockingOp.taskId
              ? () => void api.cancelTask(globalBlockingOp.taskId!)
              : undefined
          }
          onShowConsole={() => setActivityOpen(true)}
        />
      )}

      {/* Modals */}
      {modal?.type === "addRepo" && (
        <AddRepoModal
          dict={dict}
          onSubmit={handleSubmitAddRepo}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "checkout" && (
        <CheckoutModal
          dict={dict}
          svnVersion={svnVersion}
          initialUrl={modal.initialUrl || activeRepoUrl || ""}
          defaultStorePristine={config?.settings.defaultStorePristine}
          defaultCompat={config?.settings.defaultCompatibleVersion}
          liveDetail={latestActivityLine}
          onCancelTask={
            primaryOp?.taskId ? () => void api.cancelTask(primaryOp.taskId!) : undefined
          }
          onSubmit={handleCheckout}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "commit" && (
        <CommitModal
          dict={dict}
          wcPath={activeWcPath ?? ""}
          entries={statusEntries}
          preselected={selectedPaths}
          recentMessages={config?.recentCommitMessages ?? []}
          initialMessage={(activeWcPath && (mergeMessages[activeWcPath] || loadCommitDraft(activeWcPath))) || ""}
          onCheckRootMergeinfo={activeWcPath ? () => rootMergeinfoChanged(activeWcPath) : undefined}
          liveDetail={latestActivityLine}
          onCancelTask={
            primaryOp?.taskId ? () => void api.cancelTask(primaryOp.taskId!) : undefined
          }
          onSubmit={handleCommit}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "branchTag" && (
        <BranchTagModal
          dict={dict}
          sourceUrl={modal.sourceUrl}
          revision={modal.revision}
          canSwitch={Boolean(activeWcInfo && modal.sourceUrl === activeWcInfo.url)}
          liveDetail={latestActivityLine}
          onSubmit={handleBranchTag}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "merge" && activeWcPath && activeWcInfo && (
        <MergeModal
          dict={dict}
          wcPath={activeWcPath}
          currentUrl={activeWcInfo.url}
          repoRoot={activeWcInfo.repoRoot}
          initialSourceUrl={modal.sourceUrl}
          initialRevRange={modal.initialRevRange}
          initialReverse={modal.reverse}
          liveDetail={latestActivityLine}
          onCancelTask={
            primaryOp?.taskId ? () => void api.cancelTask(primaryOp.taskId!) : undefined
          }
          onRun={handleMerge}
          onUpdate={() => handleUpdate()}
          onMerged={(message) =>
            setMergeMessages((prev) => {
              const before = prev[activeWcPath];
              if (before === message) return prev;
              return { ...prev, [activeWcPath]: before ? `${before}\n\n${message}` : message };
            })
          }
          onResolveConflicts={(paths, returnToMerge) =>
            setModal({ type: "conflictResolver", paths, returnToMerge })
          }
          onCommit={() => {
            setSelectedPaths(new Set());
            setModal({ type: "commit" });
          }}
          onClose={() => setModal(null)}
        />
      )}

      {(modal?.type === "switch" || modal?.type === "relocate") && activeWcInfo && (
        <SwitchRelocateModal
          dict={dict}
          mode={modal.type}
          currentUrl={activeWcInfo.url}
          repoRoot={activeWcInfo.repoRoot}
          modifiedCount={statusEntries.filter((s) => isTrackedCommitableStatus(s.itemStatus, s.propsStatus)).length}
          liveDetail={latestActivityLine}
          onCancelTask={
            primaryOp?.taskId ? () => void api.cancelTask(primaryOp.taskId!) : undefined
          }
          onSwitch={handleSwitch}
          onRelocate={handleRelocate}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "cleanup" && activeWcPath && (
        <CleanupUpgradeModal
          dict={dict}
          wcPath={activeWcPath}
          initialTab={modal.tab}
          svnVersion={svnVersion}
          currentFormat={activeWcInfo?.wcFormat}
          storePristine={activeWcInfo?.storePristine}
          liveDetail={latestActivityLine}
          onCleanup={handleCleanup}
          onUpgrade={handleUpgrade}
          onError={handleError}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "conflict" && activeWcPath && (
        <ConflictModal
          dict={dict}
          paths={modal.paths}
          onOpenVisualResolver={() =>
            setModal({ type: "conflictResolver", paths: modal.paths })
          }
          onResolve={async (accept) => {
            const targetWcPath = activeWcPath;
            try {
              await runTrackedOp(
                { kind: "resolve", label: dict.loading.resolving, wcPath: targetWcPath, blocking: false },
                async () => {
                  await api.resolve(targetWcPath, modal.paths, accept);
                  await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
                }
              );
            } catch (err) {
              handleError(err, targetWcPath);
              throw err;
            }
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "conflictResolver" && activeWcPath && (
        <ConflictResolverModal
          dict={dict}
          wcPath={activeWcPath}
          paths={modal.paths}
          onRefreshAfterResolve={async (resolvedPaths) => {
            const targetWcPath = activeWcPath;
            await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
            if (
              activeWcPathRef.current === targetWcPath &&
              focusedEntry &&
              resolvedPaths.includes(focusedEntry.relPath)
            ) {
              void loadDiffForEntry(targetWcPath, focusedEntry, ignoreWs);
            }
          }}
          onQuickResolve={async (targetPaths, accept) => {
            const targetWcPath = activeWcPath;
            try {
              await runTrackedOp(
                { kind: "resolve", label: dict.loading.resolving, wcPath: targetWcPath, blocking: false },
                async () => {
                  await api.resolve(targetWcPath, targetPaths, accept);
                  await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
                  if (
                    activeWcPathRef.current === targetWcPath &&
                    focusedEntry &&
                    targetPaths.includes(focusedEntry.relPath)
                  ) {
                    void loadDiffForEntry(targetWcPath, focusedEntry, ignoreWs);
                  }
                }
              );
            } catch (err) {
              handleError(err, targetWcPath);
              throw err;
            }
          }}
          onNotify={(text, kind) => notifyForWc(activeWcPath, text, kind)}
          onError={(err) => handleError(err, activeWcPath)}
          onClose={() => setModal(modal.returnToMerge ? { type: "merge" } : null)}
        />
      )}

      {(modal?.type === "create-patch" || modal?.type === "apply-patch" || modal?.type === "export") && (
        <PatchExportModal
          dict={dict}
          mode={modal.type}
          defaultSource={modal.type === "export" ? modal.source || activeWcInfo?.url || activeWcPath || "" : ""}
          defaultRevision={modal.type === "export" ? modal.revision || "HEAD" : "HEAD"}
          liveDetail={latestActivityLine}
          onCancelTask={
            primaryOp?.taskId ? () => void api.cancelTask(primaryOp.taskId!) : undefined
          }
          onCreatePatch={
            activeWcPath
              ? async (out) => {
                  const targetWcPath = activeWcPath;
                  try {
                    await runTrackedOp(
                      { kind: "patch", label: dict.loading.creatingPatch, wcPath: targetWcPath, blocking: false },
                      async () => {
                        await api.createPatch(targetWcPath, Array.from(selectedPaths), out);
                        notifyForWc(targetWcPath, dict.toast.patchSaved, "success");
                      }
                    );
                  } catch (err) {
                    handleError(err, targetWcPath);
                    throw err;
                  }
                }
              : undefined
          }
          onApplyPatch={
            activeWcPath
              ? async (patchFile, dryRun) => {
                  const targetWcPath = activeWcPath;
                  try {
                    await runTrackedOp(
                      { kind: "patch", label: dict.loading.applyingPatch, wcPath: targetWcPath, blocking: false },
                      async () => {
                        const res = await api.applyPatch(targetWcPath, patchFile, dryRun);
                        notifyForWc(targetWcPath, `${dict.toast.patchApplied}: ${res.lines[0] || "OK"}`, "success");
                        if (!dryRun) await refreshWc(targetWcPath, false, includeAllFiles, { reason: "write" });
                      }
                    );
                  } catch (err) {
                    handleError(err, targetWcPath);
                    throw err;
                  }
                }
              : undefined
          }
          onExport={async (src, dst, rev, force) => {
            const taskId = crypto.randomUUID();
            try {
              await runTrackedOp(
                { kind: "export", label: dict.loading.exporting, blocking: false, taskId },
                async () => {
                  await api.exportCopy(src, dst, rev, force, null, taskId);
                  notify(dict.toast.exported, "success");
                }
              );
            } catch (err) {
              handleError(err);
              throw err;
            }
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "compareRevision" && (
        <CompareRevisionModal
          dict={dict}
          wcPath={modal.wcPath}
          relPath={modal.relPath}
          repoTargetUrl={modal.repoTargetUrl}
          initialRevision={modal.initialRevision}
          initialRightRevision={modal.initialRightRevision}
          showFullFile={showFullFile}
          onToggleShowFullFile={toggleDiffShowFullFile}
          platform={platform}
          externalEditor={config?.settings.externalEditor}
          onError={handleError}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "revisionCompare" && (
        <RevisionCompareModal
          dict={dict}
          target={modal.target}
          wcPath={modal.wcPath}
          scopeLabel={modal.scopeLabel}
          initialLeftRev={modal.initialLeftRev}
          initialRightRev={modal.initialRightRev}
          showFullFile={showFullFile}
          onToggleShowFullFile={toggleDiffShowFullFile}
          platform={platform}
          externalEditor={config?.settings.externalEditor}
          onError={handleError}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "settings" && config && (
        <SettingsModal
          dict={dict}
          settings={config.settings}
          svnVersion={svnVersion}
          onSave={handleSaveSettings}
          onClose={() => setModal(null)}
        />
      )}

      {/* Independent topmost overlays (never clobber underlying modals) */}
      {dialogModal && (
        <DialogModal
          key={dialogModal.id}
          dict={dict}
          request={dialogModal.req}
          onResolve={(result) => {
            const current = dialogModal;
            setDialogModal(null);
            current.resolve(result);
          }}
        />
      )}

      {authModal && (
        <AuthModal
          key={authModal.id}
          dict={dict}
          mode={authModal.req.mode}
          realm={authModal.req.realm}
          sslFailures={authModal.req.sslFailures}
          initialUsername={authModal.req.initialUsername}
          message={authModal.req.message}
          onRetry={(auth) => {
            const current = authModal;
            setAuthModal(null);
            current.resolve(auth);
          }}
          onClose={() => {
            const current = authModal;
            setAuthModal(null);
            current.resolve(null);
          }}
        />
      )}

      {/* Toasts */}
      <div
        className="toast-stack"
        style={activityElevated ? { bottom: activityHeight + 20 } : undefined}
      >
        {toasts.map((t) => (
          <div key={t.id} className={`toast-item ${t.kind}`}>
            {t.kind === "success" ? (
              <CheckCircle2 size={15} color="#22c55e" style={{ flexShrink: 0, marginTop: 1 }} />
            ) : t.kind === "error" ? (
              <XCircle size={15} color="#ef4444" style={{ flexShrink: 0, marginTop: 1 }} />
            ) : (
              <Info size={15} color="var(--accent)" style={{ flexShrink: 0, marginTop: 1 }} />
            )}
            <span className="toast-message">{t.message}</span>
            {t.action && (
              <button
                className="btn sm"
                onClick={() => {
                  dismissToast(t.id);
                  t.action?.run();
                }}
              >
                {t.action.label}
              </button>
            )}
            {t.kind === "error" && (
              <button
                className="mini-icon-btn"
                title={dict.common.copy}
                aria-label={dict.common.copy}
                onClick={() => void copyText(t.message)}
              >
                <Copy size={13} />
              </button>
            )}
            <button
              className="mini-icon-btn"
              title={dict.common.close}
              aria-label={dict.common.close}
              onClick={() => dismissToast(t.id)}
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
