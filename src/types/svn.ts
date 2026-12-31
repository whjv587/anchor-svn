export interface SvnVersionInfo {
  binaryPath: string;
  source: "bundled" | "custom" | "system";
  version: string;
  major: number;
  minor: number;
  patch: number;
  supports115: boolean;
  supportsStorePristine: boolean;
  supportsCompatibleVersion: boolean;
  supportedWcFormats: string[];
  supportedCompatibleVersions: string[];
  raModules: string[];
  svnadminPath?: string | null;
}

export interface SavedLogin {
  scope: string;
  username: string;
  label: string;
}

export interface AuthOptions {
  username?: string | null;
  password?: string | null;
  trustServerCertFailures?: string | null;
  noAuthCache?: boolean;
  realm?: string | null;
}

export interface WcInfo {
  path: string;
  url: string;
  relativeUrl: string;
  repoRoot: string;
  repoUuid: string;
  revision: number;
  nodeKind: string;
  lastChangedAuthor: string;
  lastChangedRev: number;
  lastChangedDate: string;
  wcRoot: string;
  schedule: string;
  depth: string;
  wcFormat?: number | null;
  wcCompatibleVersion?: string | null;
  storePristine?: boolean | null;
}

export interface WcDiskStats {
  wcBytes: number;
  svnDirBytes: number;
  pristineBytes: number;
  pristineFileCount: number;
}

export interface StatusEntry {
  path: string;
  relPath: string;
  name: string;
  itemStatus: string;
  propsStatus: string;
  revision?: number | null;
  commitRev?: number | null;
  commitAuthor?: string | null;
  commitDate?: string | null;
  repoItemStatus?: string | null;
  repoPropsStatus?: string | null;
  repoRev?: number | null;
  repoAuthor?: string | null;
  lockOwner?: string | null;
  lockComment?: string | null;
  repoLockOwner?: string | null;
  treeConflicted: boolean;
  switched: boolean;
  copied: boolean;
  changelist?: string | null;
  isDir: boolean;
}

export interface LogPath {
  action: string;
  kind: string;
  path: string;
  copyfromPath?: string | null;
  copyfromRev?: number | null;
}

export interface LogEntry {
  revision: number;
  author: string;
  date: string;
  message: string;
  paths: LogPath[];
  mergedRevisions: LogEntry[];
}

export interface RepoEntry {
  kind: string;
  name: string;
  path: string;
  fullUrl: string;
  size?: number | null;
  commitRev: number;
  commitAuthor: string;
  commitDate: string;
  lockOwner?: string | null;
  lockComment?: string | null;
}

export interface BlameLine {
  lineNumber: number;
  revision?: number | null;
  author?: string | null;
  date?: string | null;
  content: string;
}

export interface PropertyItem {
  target: string;
  name: string;
  value: string;
}

export interface InlineSegment {
  text: string;
  emphasized: boolean;
}

export interface DiffLine {
  kind: "context" | "add" | "delete" | "meta";
  oldLineNo?: number | null;
  newLineNo?: number | null;
  content: string;
  segments: InlineSegment[];
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldHeader: string;
  newHeader: string;
  isBinary: boolean;
  isPropertyOnly: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  rawMeta: string[];
}

export interface DiffResult {
  files: DiffFile[];
  truncated: boolean;
  totalBytes: number;
}

export interface ImageDiffData {
  path: string;
  mimeType: string;
  oldDataUri?: string | null;
  newDataUri?: string | null;
  oldBytes?: number | null;
  newBytes?: number | null;
  tooLarge: boolean;
}

export type CompareRevisionStatus =
  | "ok"
  | "identical"
  | "binary_diff"
  | "binary_identical"
  | "missing_in_revision"
  | "missing_in_wc"
  | "missing_in_right"
  | "missing_in_both"
  | "unversioned";

export interface CompareRevisionResult {
  path: string;
  revision: string;
  leftLabel: string;
  rightLabel: string;
  status: CompareRevisionStatus;
  diff: DiffResult;
  imageDiff?: ImageDiffData | null;
  oldBytes?: number | null;
  newBytes?: number | null;
  note?: string | null;
}

export interface DiffSummaryEntry {
  path: string;
  fullTarget: string;
  itemStatus: string;
  propsStatus: string;
  kind: "file" | "dir" | string;
}

export interface DiffSummaryResult {
  target: string;
  targetUrl?: string | null;
  leftRev: string;
  rightRev: string;
  entries: DiffSummaryEntry[];
}

export interface ConflictLine {
  lineNo: number;
  text: string;
  segments: InlineSegment[];
}

export interface ConflictSegment {
  kind: "common" | "conflict";
  conflictIndex?: number | null;
  commonLines: string[];
  commonStartLine: number;
  mineLabel?: string | null;
  baseLabel?: string | null;
  theirsLabel?: string | null;
  mineLines: ConflictLine[];
  baseLines: string[];
  theirsLines: ConflictLine[];
  rawLines: string[];
  startLine: number;
}

export interface ConflictSidecarInfo {
  mineFile?: string | null;
  baseFile?: string | null;
  theirsFile?: string | null;
  propRejectFile?: string | null;
  mineBytes?: number | null;
  baseBytes?: number | null;
  theirsBytes?: number | null;
}

export type ConflictInspectionMode =
  | "markers"
  | "no_markers_text"
  | "binary"
  | "missing"
  | "tree_only"
  | "prop_only";

export interface ConflictFileInspection {
  relPath: string;
  absPath: string;
  mode: ConflictInspectionMode;
  hasTextConflict: boolean;
  hasPropConflict: boolean;
  hasTreeConflict: boolean;
  treeConflictDetail?: string | null;
  propRejectContent?: string | null;
  eol: string;
  trailingNewline: boolean;
  conflictCount: number;
  mineLabel: string;
  baseLabel?: string | null;
  theirsLabel: string;
  segments: ConflictSegment[];
  workingText?: string | null;
  sidecars: ConflictSidecarInfo;
}

export interface ShelfItem {
  id: string;
  name: string;
  wcPath: string;
  createdAt: string;
  message: string;
  files: string[];
  patchPath: string;
  lineAdditions: number;
  lineDeletions: number;
  /** Missing for shelves that only hold a patch (made before v0.5.3) */
  snapshotDir?: string | null;
  /** Backup made by the app before a revert */
  auto?: boolean;
}

export interface ShelfApplyResult {
  applied: string[];
  conflicts: { path: string; reason: "changed" | "exists" | "property" | "failed" }[];
}

export interface CheckoutOptions {
  url: string;
  targetDir: string;
  revision?: string | null;
  depth?: string | null;
  ignoreExternals?: boolean;
  storePristine?: boolean | null;
  compatibleVersion?: string | null;
  auth?: AuthOptions | null;
}

export interface MergeOptions {
  wcPath: string;
  mode: "range" | "reintegrate" | "two-tree";
  sourceUrl?: string | null;
  sourceRevRange?: string | null;
  url1?: string | null;
  rev1?: string | null;
  url2?: string | null;
  rev2?: string | null;
  dryRun?: boolean;
  /** Undo the revisions in sourceRevRange instead of applying them */
  reverse?: boolean;
  recordOnly?: boolean;
  force?: boolean;
  allowMixedRevisions?: boolean;
  ignoreAncestry?: boolean;
  depth?: string | null;
  whitespace?: "change" | "all" | null;
  ignoreEol?: boolean;
  accept?: string | null;
  auth?: AuthOptions | null;
}

export type MergeAction =
  | "added"
  | "deleted"
  | "updated"
  | "merged"
  | "replaced"
  | "existed"
  | "props"
  | "mergeinfo"
  | "skipped"
  | "conflicted";

export interface MergeChange {
  /** Relative to the working copy; "." is its root */
  path: string;
  action: MergeAction;
  textConflict: boolean;
  propConflict: boolean;
  treeConflict: boolean;
  propsChanged: boolean;
}

export interface MergeResult {
  stdout: string;
  stderr: string;
  changes: MergeChange[];
  /** Paths still in conflict after the merge */
  conflicts: string[];
  /** svn stopped at a conflicting range; later ranges were not merged */
  interrupted: boolean;
}

export interface MergePreflight {
  wcUrl: string;
  minRevision: number;
  maxRevision: number;
  mixedRevisions: boolean;
  behindHead: boolean;
  modifiedCount: number;
  conflictedCount: number;
}

export interface MergeInfoRev {
  revision: number;
  partial: boolean;
}

export interface MergeInfoResult {
  eligible: MergeInfoRev[];
  merged: MergeInfoRev[];
}

export interface CleanupOptions {
  wcPath: string;
  removeUnversioned?: boolean;
  removeIgnored?: boolean;
  vacuumPristines?: boolean;
  includeExternals?: boolean;
}

export interface ActivityEvent {
  taskId: string;
  command: string;
  stream: "meta" | "stdout" | "stderr" | "done";
  line: string;
  exitCode?: number | null;
  durationMs?: number | null;
  timestamp: string;
}

export interface BookmarkGroup {
  id: string;
  name: string;
  scope: "wc" | "repo";
  collapsed: boolean;
  color?: string | null;
}

export interface WorkingCopyBookmark {
  id: string;
  name: string;
  label?: string | null;
  groupId?: string | null;
  path: string;
  url?: string | null;
  wcFormat?: number | null;
  storePristine?: boolean | null;
  lastOpened: string;
}

export interface RepoBookmark {
  id: string;
  name: string;
  label?: string | null;
  groupId?: string | null;
  url: string;
}

export interface AppSettings {
  svnBinaryPath?: string | null;
  language: "zh" | "en";
  theme: "system" | "light" | "dark";
  defaultStorePristine?: boolean | null;
  defaultCompatibleVersion?: string | null;
  externalEditor?: string | null;
  diffShowFullFile?: boolean;
  remoteCheckMinutes?: number;
}

export type ExternalOpenMode = "editor" | "default" | "open_with" | "reveal";

export interface AppConfig {
  workingCopies: WorkingCopyBookmark[];
  repositories: RepoBookmark[];
  groups: BookmarkGroup[];
  settings: AppSettings;
  recentCommitMessages: string[];
  shelves: ShelfItem[];
}

export interface CommandOutputResult {
  stdout: string;
  stderr: string;
  lines: string[];
}

export interface UpdateResult {
  stdout: string;
  stderr: string;
  changes: MergeChange[];
  conflicts: number;
  skipped: number;
  revision?: number | null;
}

export interface UpgradeResult {
  stdout: string;
  stderr: string;
  lines: string[];
  upgradePath: "one-command" | "manual" | "format-only" | "noop" | string;
  wcFormat?: number | null;
  storePristine?: boolean | null;
  upgradedFormat: boolean;
  enabledNoPristine: boolean;
  updatedWcCount: number;
  externalsUpdatedCount: number;
  pristineBytesBefore: number;
  pristineBytesAfter: number;
  freedBytes: number;
  dehydratedCount: number;
  retainedHydratedCount: number;
}

export type StructuredSvnError =
  | { kind: "BinaryNotFound"; details: { searched: string[] } }
  | { kind: "AuthRequired"; details: { realm?: string | null; message: string } }
  | { kind: "SslCertUntrusted"; details: { failures: string[]; message: string } }
  | { kind: "WorkingCopyLocked"; details: { path?: string | null; message: string } }
  | { kind: "WorkingCopyTooOld"; details: { message: string } }
  | { kind: "Conflict"; details: { message: string } }
  | { kind: "OutOfDate"; details: { message: string } }
  | { kind: "AlreadyExists"; details: { path: string } }
  | { kind: "Cancelled" }
  | { kind: "CommandFailed"; details: { code?: number | null; stderr: string; command: string } }
  | { kind: "ParseError"; details: { message: string } }
  | { kind: "Io"; details: { message: string } };

export type ActiveTab = "status" | "log" | "blame" | "repo" | "properties" | "shelves" | "info";
