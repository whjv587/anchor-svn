import { open } from "@tauri-apps/plugin-dialog";
import type { ExternalOpenMode } from "../types/svn";
import { api } from "./tauri";

export interface MaterializeSideTarget {
  wcPath?: string | null;
  target: string;
  relPath: string;
  /** Omit or pass "WORKING" for the real local working copy file; pass e.g. "BASE" or "1234" for an SVN revision snapshot. */
  revision?: string | null;
}

/**
 * Materializes a diff side (real working file or read-only SVN revision snapshot)
 * and opens it using the requested external app mode:
 * - `"editor"`: configured External Editor (or OS default app if unset)
 * - `"default"`: OS default associated application
 * - `"open_with"`: macOS `/Applications` picker + `open -a`, Windows native Open With dialog, or Linux binary picker
 * - `"reveal"`: highlight file in Finder / File Explorer
 */
export async function openDiffSideInExternalApp(
  spec: MaterializeSideTarget,
  mode: ExternalOpenMode,
  opts: {
    platform: string;
    pickerTitle: string;
  }
): Promise<boolean> {
  let chosenAppPath: string | null = null;

  if (mode === "open_with") {
    if (opts.platform === "macos") {
      const selected = await open({
        directory: false,
        multiple: false,
        defaultPath: "/Applications",
        title: opts.pickerTitle,
      });
      if (typeof selected !== "string" || !selected.trim()) {
        return false;
      }
      chosenAppPath = selected;
    } else if (opts.platform === "linux") {
      const selected = await open({
        directory: false,
        multiple: false,
        defaultPath: "/usr/bin",
        title: opts.pickerTitle,
      });
      if (typeof selected !== "string" || !selected.trim()) {
        return false;
      }
      chosenAppPath = selected;
    }
    // On Windows, leaving chosenAppPath = null launches the native Windows "Open With" dialog (OpenAs_RunDLL).
  }

  const localPath = await api.materializeFile(
    spec.wcPath ?? null,
    spec.target,
    spec.relPath,
    spec.revision ?? null
  );

  await api.openFileWithMode(localPath, mode, chosenAppPath);
  return true;
}
