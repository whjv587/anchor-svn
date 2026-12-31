import { invoke } from "@tauri-apps/api/core";
import type {
  AppConfig,
  AppSettings,
  AuthOptions,
  BlameLine,
  BookmarkGroup,
  CheckoutOptions,
  CleanupOptions,
  CommandOutputResult,
  CompareRevisionResult,
  ConflictFileInspection,
  DiffResult,
  DiffSummaryResult,
  ImageDiffData,
  LogEntry,
  MergeInfoResult,
  MergeOptions,
  MergePreflight,
  MergeResult,
  PropertyItem,
  RepoBookmark,
  RepoEntry,
  ShelfApplyResult,
  ShelfItem,
  UpdateResult,
  StatusEntry,
  StructuredSvnError,
  SvnVersionInfo,
  UpgradeResult,
  WcDiskStats,
  WcInfo,
  WorkingCopyBookmark,
} from "../types/svn";

export interface AuthPromptRequest {
  mode: "auth" | "ssl";
  realm?: string | null;
  sslFailures?: string[];
  message: string;
  initialUsername?: string;
}

type AuthPromptHandler = (req: AuthPromptRequest) => Promise<AuthOptions | null>;

let authPromptHandler: AuthPromptHandler | null = null;
const sessionAuthByRealm = new Map<string, AuthOptions>();
let sessionSslTrust: string | null = null;
let lastUsedUsername = "";
let pendingAuthPrompt: Promise<AuthOptions | null> | null = null;

export function registerAuthPromptHandler(handler: AuthPromptHandler | null): void {
  authPromptHandler = handler;
}

export function clearSessionAuth(): void {
  sessionAuthByRealm.clear();
  sessionSslTrust = null;
  lastUsedUsername = "";
}

function normalizeRealmKey(realm?: string | null): string {
  const trimmed = realm?.trim();
  return trimmed ? trimmed : "__default__";
}

function mergeAuth(base?: AuthOptions | null, override?: AuthOptions | null): AuthOptions | null {
  const merged: AuthOptions = {};
  const username = override?.username !== undefined ? override.username : base?.username;
  const password = override?.password !== undefined ? override.password : base?.password;
  const noAuthCache = override?.noAuthCache !== undefined ? override.noAuthCache : base?.noAuthCache;
  const realm = override?.realm !== undefined ? override.realm : base?.realm;

  const trustParts = new Set<string>();
  for (const raw of [base?.trustServerCertFailures, override?.trustServerCertFailures]) {
    if (!raw) continue;
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed) trustParts.add(trimmed);
    }
  }

  if (username != null && username !== "") merged.username = username;
  if (password != null && password !== "") merged.password = password;
  if (trustParts.size > 0) merged.trustServerCertFailures = Array.from(trustParts).join(",");
  if (noAuthCache) merged.noAuthCache = true;
  if (realm != null && realm.trim() !== "") merged.realm = realm.trim();

  return Object.keys(merged).length > 0 ? merged : null;
}

async function requestAuthCredentials(req: AuthPromptRequest): Promise<AuthOptions | null> {
  if (!authPromptHandler) return null;

  if (pendingAuthPrompt) {
    return pendingAuthPrompt;
  }

  const handler = authPromptHandler;
  const promise = handler(req).finally(() => {
    if (pendingAuthPrompt === promise) {
      pendingAuthPrompt = null;
    }
  });
  pendingAuthPrompt = promise;
  return promise;
}

async function withAuthRetry<T>(
  initialAuth: AuthOptions | null | undefined,
  fn: (auth: AuthOptions | null) => Promise<T>
): Promise<T> {
  // Start with only caller-provided auth + session SSL trust so SVN's native auth cache
  // and the backend's upgrade-resilient Keychain lookup run first without cross-repo leakage.
  let effectiveAuth = mergeAuth(
    sessionSslTrust ? { trustServerCertFailures: sessionSslTrust } : null,
    initialAuth
  );
  const triedSessionRealms = new Set<string>();
  const maxAttempts = 6;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const result = await fn(effectiveAuth);
      if (effectiveAuth?.trustServerCertFailures) {
        sessionSslTrust =
          mergeAuth(
            sessionSslTrust ? { trustServerCertFailures: sessionSslTrust } : null,
            { trustServerCertFailures: effectiveAuth.trustServerCertFailures }
          )?.trustServerCertFailures ?? sessionSslTrust;
      }
      if (effectiveAuth?.username && effectiveAuth?.password && !effectiveAuth.noAuthCache) {
        const realmKey = normalizeRealmKey(effectiveAuth.realm);
        sessionAuthByRealm.set(realmKey, {
          username: effectiveAuth.username,
          password: effectiveAuth.password,
          realm: effectiveAuth.realm ?? null,
        });
        lastUsedUsername = effectiveAuth.username;
      }
      return result;
    } catch (err) {
      const structured = parseStructuredError(err);
      if (
        !authPromptHandler ||
        !structured ||
        (structured.kind !== "AuthRequired" && structured.kind !== "SslCertUntrusted")
      ) {
        throw err;
      }

      if (structured.kind === "AuthRequired") {
        const realmKey = normalizeRealmKey(structured.details.realm);
        const cachedForRealm = sessionAuthByRealm.get(realmKey);

        if (cachedForRealm && !triedSessionRealms.has(realmKey)) {
          triedSessionRealms.add(realmKey);
          effectiveAuth = mergeAuth(effectiveAuth, {
            username: cachedForRealm.username,
            password: cachedForRealm.password,
            realm: structured.details.realm ?? cachedForRealm.realm ?? null,
          });
          continue;
        }

        if (triedSessionRealms.has(realmKey)) {
          sessionAuthByRealm.delete(realmKey);
        }

        const provided = await requestAuthCredentials({
          mode: "auth",
          realm: structured.details.realm,
          message: structured.details.message,
          initialUsername:
            effectiveAuth?.username ?? cachedForRealm?.username ?? lastUsedUsername ?? "",
        });

        if (!provided) {
          throw { kind: "Cancelled" } as StructuredSvnError;
        }

        effectiveAuth = mergeAuth(effectiveAuth, {
          ...provided,
          realm: structured.details.realm ?? provided.realm ?? null,
        });
        if (effectiveAuth?.username && effectiveAuth?.password && !effectiveAuth.noAuthCache) {
          sessionAuthByRealm.set(realmKey, {
            username: effectiveAuth.username,
            password: effectiveAuth.password,
            realm: structured.details.realm ?? null,
          });
          lastUsedUsername = effectiveAuth.username;
          triedSessionRealms.add(realmKey);
        }
      } else {
        const provided = await requestAuthCredentials({
          mode: "ssl",
          sslFailures: structured.details.failures,
          message: structured.details.message,
        });

        if (!provided) {
          throw { kind: "Cancelled" } as StructuredSvnError;
        }

        effectiveAuth = mergeAuth(effectiveAuth, provided);
        if (effectiveAuth?.trustServerCertFailures) {
          sessionSslTrust = effectiveAuth.trustServerCertFailures;
        }
      }
    }
  }

  throw { kind: "Cancelled" } as StructuredSvnError;
}

export const api = {
  getPlatform: () => invoke<string>("get_platform"),
  getConfig: () => invoke<AppConfig>("get_config"),
  listSavedLogins: () => invoke<import("../types/svn").SavedLogin[]>("list_saved_logins"),
  forgetSavedLogin: (scope: string) => invoke<void>("forget_saved_login", { scope }),
  forgetAllSavedLogins: () => invoke<void>("forget_all_saved_logins"),
  updateSettings: (settings: AppSettings) => invoke<AppConfig>("update_settings", { settings }),
  getSvnVersion: (customPath?: string | null) =>
    invoke<SvnVersionInfo>("get_svn_version", { customPath: customPath ?? null }),
  probeSvnBinary: (customPath?: string | null) =>
    invoke<SvnVersionInfo>("probe_svn_binary", { customPath: customPath ?? null }),
  listDetectedSvnBinaries: () =>
    invoke<SvnVersionInfo[]>("list_detected_svn_binaries_cmd"),

  upsertWorkingCopy: (bookmark: WorkingCopyBookmark) =>
    invoke<AppConfig>("upsert_working_copy", { bookmark }),
  setWorkingCopyLabel: (id: string, label: string | null) =>
    invoke<AppConfig>("set_working_copy_label", { id, label }),
  setWorkingCopyGroup: (id: string, groupId: string | null) =>
    invoke<AppConfig>("set_working_copy_group", { id, groupId }),
  removeWorkingCopy: (id: string) => invoke<AppConfig>("remove_working_copy", { id }),
  upsertRepository: (repo: RepoBookmark) => invoke<AppConfig>("upsert_repository", { repo }),
  setRepositoryLabel: (id: string, label: string | null) =>
    invoke<AppConfig>("set_repository_label", { id, label }),
  setRepositoryGroup: (id: string, groupId: string | null) =>
    invoke<AppConfig>("set_repository_group", { id, groupId }),
  removeRepository: (id: string) => invoke<AppConfig>("remove_repository", { id }),
  upsertBookmarkGroup: (group: BookmarkGroup) =>
    invoke<AppConfig>("upsert_bookmark_group", { group }),
  removeBookmarkGroup: (id: string) => invoke<AppConfig>("remove_bookmark_group", { id }),

  watchWorkingCopy: (path: string | null) => invoke<void>("watch_working_copy", { path }),
  unwatchWorkingCopy: (path: string) => invoke<void>("unwatch_working_copy", { path }),
  cancelTask: (taskId: string) => invoke<boolean>("cancel_task", { taskId }),

  wcInfo: (
    target: string,
    revision?: string | null,
    auth?: AuthOptions | null,
    taskId?: string | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<WcInfo>("svn_info", {
        target,
        revision: revision ?? null,
        auth: resolvedAuth,
        taskId: taskId ?? null,
      })
    ),
  wcDiskStats: (wcPath: string) => invoke<WcDiskStats>("svn_wc_disk_stats", { wcPath }),

  status: (
    wcPath: string,
    checkUpdates: boolean,
    includeUnversioned: boolean,
    includeAll: boolean,
    auth?: AuthOptions | null,
    taskId?: string | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<StatusEntry[]>("svn_status", {
        wcPath,
        checkUpdates,
        includeUnversioned,
        includeAll,
        auth: resolvedAuth,
        taskId: taskId ?? null,
      })
    ),

  checkout: (options: CheckoutOptions, taskId?: string) =>
    withAuthRetry(options.auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_checkout", {
        options: { ...options, auth: resolvedAuth },
        taskId: taskId ?? null,
      })
    ),

  update: (
    wcPath: string,
    paths: string[],
    revision?: string | null,
    depth?: string | null,
    ignoreExternals?: boolean,
    auth?: AuthOptions | null,
    taskId?: string
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<UpdateResult>("svn_update", {
        wcPath,
        paths,
        revision: revision ?? null,
        depth: depth ?? null,
        ignoreExternals: ignoreExternals ?? false,
        auth: resolvedAuth,
        taskId: taskId ?? null,
      })
    ),

  commit: (
    wcPath: string,
    paths: string[],
    message: string,
    keepLocks: boolean,
    changelist?: string | null,
    auth?: AuthOptions | null,
    taskId?: string
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_commit", {
        wcPath,
        paths,
        message,
        keepLocks,
        changelist: changelist ?? null,
        auth: resolvedAuth,
        taskId: taskId ?? null,
      })
    ),

  /** Resolves to the shelf that can undo the revert, or null when there was nothing to save. */
  revert: (
    wcPath: string,
    paths: string[],
    recursive: boolean,
    backup: boolean,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<ShelfItem | null>("svn_revert", {
        wcPath,
        paths,
        recursive,
        backup,
        auth: resolvedAuth,
      })
    ),

  add: (wcPath: string, paths: string[], force: boolean, parents: boolean) =>
    invoke<CommandOutputResult>("svn_add", { wcPath, paths, force, parents }),

  delete: (wcPath: string, paths: string[], keepLocal: boolean, force: boolean) =>
    invoke<CommandOutputResult>("svn_delete", { wcPath, paths, keepLocal, force }),

  move: (wcPath: string, src: string, dst: string) =>
    invoke<CommandOutputResult>("svn_move", { wcPath, src, dst }),

  copy: (
    src: string,
    dst: string,
    message: string,
    revision?: string | null,
    parents?: boolean,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_copy", {
        src,
        dst,
        message,
        revision: revision ?? null,
        parents: parents ?? true,
        auth: resolvedAuth,
      })
    ),

  diffWorking: (
    wcPath: string,
    paths: string[],
    ignoreWhitespace: boolean,
    fullContext = false,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<DiffResult>("svn_diff_working", {
        wcPath,
        paths,
        ignoreWhitespace,
        fullContext,
        auth: resolvedAuth,
      })
    ),

  diffRevisions: (
    target: string,
    rev1?: string | null,
    rev2?: string | null,
    changeRev?: number | null,
    ignoreWhitespace?: boolean,
    fullContext = false,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<DiffResult>("svn_diff_revisions", {
        target,
        rev1: rev1 ?? null,
        rev2: rev2 ?? null,
        changeRev: changeRev ?? null,
        ignoreWhitespace: ignoreWhitespace ?? false,
        fullContext,
        auth: resolvedAuth,
      })
    ),

  imageDiff: (
    wcPath: string,
    relPath: string,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<ImageDiffData | null>("svn_image_diff", { wcPath, relPath, auth: resolvedAuth })
    ),

  compareFileRevision: (
    wcPath: string,
    relPath: string,
    revision: string,
    repoTargetUrl?: string | null,
    ignoreWhitespace?: boolean,
    fullContext = false,
    auth?: AuthOptions | null,
    rightRevision?: string | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CompareRevisionResult>("svn_compare_file_revision", {
        wcPath,
        relPath,
        revision,
        rightRevision: rightRevision ?? null,
        repoTargetUrl: repoTargetUrl ?? null,
        ignoreWhitespace: ignoreWhitespace ?? false,
        fullContext,
        auth: resolvedAuth,
      })
    ),

  diffSummary: (
    target: string,
    wcPath: string | null | undefined,
    leftRev: string,
    rightRev: string,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<DiffSummaryResult>("svn_diff_summary", {
        target,
        wcPath: wcPath ?? null,
        leftRev,
        rightRev,
        auth: resolvedAuth,
      })
    ),

  materializeFile: (
    wcPath: string | null | undefined,
    target: string,
    relPath: string,
    revision?: string | null,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<string>("svn_materialize_file", {
        wcPath: wcPath ?? null,
        target,
        relPath,
        revision: revision ?? null,
        auth: resolvedAuth,
      })
    ),

  log: (
    target: string,
    limit: number,
    startRev?: string | null,
    endRev?: string | null,
    stopOnCopy?: boolean,
    useMergeHistory?: boolean,
    search?: string | null,
    auth?: AuthOptions | null,
    taskId?: string | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<LogEntry[]>("svn_log", {
        target,
        limit,
        startRev: startRev ?? null,
        endRev: endRev ?? null,
        stopOnCopy: stopOnCopy ?? false,
        useMergeHistory: useMergeHistory ?? false,
        search: search ?? null,
        auth: resolvedAuth,
        taskId: taskId ?? null,
      })
    ),

  list: (url: string, revision?: string | null, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<RepoEntry[]>("svn_list", { url, revision: revision ?? null, auth: resolvedAuth })
    ),

  cat: (target: string, revision?: string | null, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<string>("svn_cat", { target, revision: revision ?? null, auth: resolvedAuth })
    ),

  blame: (
    target: string,
    revision?: string | null,
    useMergeHistory?: boolean,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<BlameLine[]>("svn_blame", {
        target,
        revision: revision ?? null,
        useMergeHistory: useMergeHistory ?? false,
        auth: resolvedAuth,
      })
    ),

  proplist: (target: string, recursive: boolean, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<PropertyItem[]>("svn_proplist", { target, recursive, auth: resolvedAuth })
    ),
  propset: (target: string, name: string, value: string) =>
    invoke<CommandOutputResult>("svn_propset", { target, name, value }),
  propdel: (target: string, name: string) =>
    invoke<CommandOutputResult>("svn_propdel", { target, name }),
  addToIgnore: (parentDir: string, pattern: string, recursive = false) =>
    invoke<CommandOutputResult>("svn_add_to_ignore", { parentDir, pattern, recursive }),

  repairMove: (wcPath: string, from: string, to: string) =>
    invoke<void>("svn_repair_move", { wcPath, from, to }),

  moveToTrash: (wcPath: string, paths: string[]) =>
    invoke<void>("move_to_trash", { wcPath, paths }),

  /** null for binary or very large files */
  previewUnversioned: (wcPath: string, path: string) =>
    invoke<DiffResult | null>("preview_unversioned", { wcPath, path }),

  revertToRevision: (wcPath: string, path: string, revision: number, taskId?: string) =>
    withAuthRetry(null, (auth) =>
      invoke<UpdateResult>("svn_revert_to_revision", {
        wcPath,
        path,
        revision,
        auth,
        taskId: taskId ?? null,
      })
    ),

  lock: (wcPath: string, paths: string[], message: string, force: boolean, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_lock", { wcPath, paths, message, force, auth: resolvedAuth })
    ),
  unlock: (wcPath: string, paths: string[], force: boolean, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_unlock", { wcPath, paths, force, auth: resolvedAuth })
    ),

  changelistAdd: (wcPath: string, name: string, paths: string[]) =>
    invoke<CommandOutputResult>("svn_changelist_add", { wcPath, name, paths }),
  changelistRemove: (wcPath: string, paths: string[]) =>
    invoke<CommandOutputResult>("svn_changelist_remove", { wcPath, paths }),

  resolve: (wcPath: string, paths: string[], accept: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_resolve", { wcPath, paths, accept, auth: resolvedAuth })
    ),

  inspectConflict: (wcPath: string, relPath: string) =>
    invoke<ConflictFileInspection>("svn_inspect_conflict", { wcPath, relPath }),

  saveConflictResolution: (
    wcPath: string,
    relPath: string,
    content: string,
    markResolved: boolean,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_save_conflict_resolution", {
        wcPath,
        relPath,
        content,
        markResolved,
        auth: resolvedAuth,
      })
    ),

  switchUrl: (
    wcPath: string,
    url: string,
    revision?: string | null,
    ignoreAncestry?: boolean,
    auth?: AuthOptions | null,
    taskId?: string
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<UpdateResult>("svn_switch", {
        wcPath,
        url,
        revision: revision ?? null,
        ignoreAncestry: ignoreAncestry ?? false,
        auth: resolvedAuth,
        taskId: taskId ?? null,
      })
    ),

  relocate: (wcPath: string, fromUrl: string, toUrl: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_relocate", {
        wcPath,
        fromUrl,
        toUrl,
        auth: resolvedAuth,
      })
    ),

  merge: (options: MergeOptions, taskId?: string) =>
    withAuthRetry(options.auth, (resolvedAuth) =>
      invoke<MergeResult>("svn_merge", {
        options: { ...options, auth: resolvedAuth },
        taskId: taskId ?? null,
      })
    ),
  mergePreflight: (wcPath: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<MergePreflight>("svn_merge_preflight", { wcPath, auth: resolvedAuth })
    ),
  mergeinfo: (sourceUrl: string, wcPath: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<MergeInfoResult>("svn_mergeinfo", { sourceUrl, wcPath, auth: resolvedAuth })
    ),

  cleanupPreview: (wcPath: string, unversioned: boolean, ignored: boolean) =>
    invoke<string[]>("svn_cleanup_preview", { wcPath, unversioned, ignored }),

  cleanup: (options: CleanupOptions) =>
    invoke<CommandOutputResult>("svn_cleanup", { options }),

  upgrade: (
    wcPath: string,
    compatibleVersion?: string | null,
    enableNoPristine?: boolean | null,
    auth?: AuthOptions | null,
    taskId?: string
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<UpgradeResult>("svn_upgrade", {
        wcPath,
        compatibleVersion: compatibleVersion ?? null,
        enableNoPristine: enableNoPristine ?? null,
        auth: resolvedAuth,
        taskId: taskId ?? null,
      })
    ),

  exportCopy: (
    src: string,
    dst: string,
    revision?: string | null,
    force?: boolean,
    auth?: AuthOptions | null,
    taskId?: string
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_export", {
        src,
        dst,
        revision: revision ?? null,
        force: force ?? false,
        auth: resolvedAuth,
        taskId: taskId ?? null,
      })
    ),

  createPatch: (wcPath: string, paths: string[], outputFile: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_create_patch", {
        wcPath,
        paths,
        outputFile,
        auth: resolvedAuth,
      })
    ),

  applyPatch: (wcPath: string, patchFile: string, dryRun: boolean) =>
    invoke<CommandOutputResult>("svn_apply_patch", { wcPath, patchFile, dryRun }),

  remoteMkdir: (url: string, message: string, parents: boolean, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_remote_mkdir", {
        url,
        message,
        parents,
        auth: resolvedAuth,
      })
    ),

  importFolder: (source: string, url: string, message: string) =>
    withAuthRetry(null, (auth) =>
      invoke<CommandOutputResult>("svn_import", { source, url, message, auth })
    ),

  dirHasFiles: (path: string) => invoke<boolean>("dir_has_files", { path }),

  /** For background use: fails instead of asking for credentials. */
  remoteStatusQuiet: (wcPath: string) =>
    invoke<StatusEntry[]>("svn_status", {
      wcPath,
      checkUpdates: true,
      includeUnversioned: false,
      includeAll: false,
      auth: sessionSslTrust ? { trustServerCertFailures: sessionSslTrust } : null,
      taskId: null,
    }),

  remoteDelete: (url: string, message: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_remote_delete", { url, message, auth: resolvedAuth })
    ),

  remoteMove: (srcUrl: string, dstUrl: string, message: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<CommandOutputResult>("svn_remote_move", {
        srcUrl,
        dstUrl,
        message,
        auth: resolvedAuth,
      })
    ),

  shelfList: (wcPath?: string | null) =>
    invoke<ShelfItem[]>("shelf_list", { wcPath: wcPath ?? null }),
  shelfCreate: (
    wcPath: string,
    paths: string[],
    name: string,
    message: string,
    revertAfter: boolean,
    auth?: AuthOptions | null
  ) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<ShelfItem>("shelf_create", {
        wcPath,
        paths,
        name,
        message,
        revertAfter,
        auth: resolvedAuth,
      })
    ),
  shelfDiff: (id: string) => invoke<DiffResult>("shelf_diff", { id }),
  shelfApply: (id: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<ShelfApplyResult>("shelf_apply", { id, auth: resolvedAuth })
    ),
  shelfPop: (id: string, auth?: AuthOptions | null) =>
    withAuthRetry(auth, (resolvedAuth) =>
      invoke<ShelfApplyResult>("shelf_pop", { id, auth: resolvedAuth })
    ),
  shelfDrop: (id: string) => invoke<void>("shelf_drop", { id }),

  createLocalRepo: (path: string) => invoke<string>("create_local_repo", { path }),

  revealInFileManager: (path: string) => invoke<void>("reveal_in_file_manager", { path }),
  openInTerminal: (path: string) => invoke<void>("open_in_terminal", { path }),
  openInExternalEditor: (path: string) => invoke<void>("open_in_external_editor", { path }),
  openFileWithMode: (path: string, mode: "editor" | "default" | "open_with" | "reveal", appPath?: string | null) =>
    invoke<void>("open_file_with_mode", { path, mode, appPath: appPath ?? null }),
};

export function parseStructuredError(err: unknown): StructuredSvnError | null {
  if (err && typeof err === "object" && "kind" in err) {
    return err as StructuredSvnError;
  }
  return null;
}

export function formatErrorMessage(err: unknown): string {
  const s = parseStructuredError(err);
  if (!s) {
    return err instanceof Error ? err.message : String(err);
  }
  switch (s.kind) {
    case "BinaryNotFound":
      return `SVN binary not found (searched: ${s.details.searched.slice(0, 4).join(", ")})`;
    case "AuthRequired":
      return s.details.message || "Authentication required";
    case "SslCertUntrusted":
      return s.details.message || "SSL certificate untrusted";
    case "WorkingCopyLocked":
      return s.details.message || "Working copy is locked";
    case "WorkingCopyTooOld":
      return s.details.message || "Working copy format is too old";
    case "Conflict":
      return s.details.message || "Conflict detected";
    case "OutOfDate":
      return s.details.message;
    case "AlreadyExists":
      return `Already exists: ${s.details.path}`;
    case "Cancelled":
      return "Operation cancelled";
    case "CommandFailed":
      return s.details.stderr || `Command failed: ${s.details.command}`;
    case "ParseError":
      return s.details.message;
    case "Io":
      return s.details.message;
  }
}
