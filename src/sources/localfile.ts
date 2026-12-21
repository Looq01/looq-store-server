/**
 * Node-only local file access. This is the ONE place outside the entries that touches node:*; it is imported
 * dynamically so the Workers bundle never evaluates it (esbuild marks node:* external on Workers).
 */
import { SourceError } from "./types.js";

type FsPromises = typeof import("node:fs/promises");
let fsP: Promise<FsPromises> | null = null;

async function fs(): Promise<FsPromises> {
  fsP ??= import(/* @vite-ignore */ "node:fs/promises").catch(() => {
    throw new SourceError("local_files_unavailable", "Local files are not available on this runtime. Use a file URL or a Google Sheet.", 400);
  });
  return fsP;
}

export interface LocalFile { bytes: Uint8Array; revision: string }

export async function readLocalFile(path: string): Promise<LocalFile> {
  const f = await fs();
  try {
    const st = await f.stat(path);
    const bytes = new Uint8Array(await f.readFile(path));
    return { bytes, revision: `${Math.floor(st.mtimeMs)}:${st.size}` };
  } catch (e: any) {
    if (e instanceof SourceError) throw e;
    throw new SourceError("file_unreadable", e?.code === "ENOENT" ? `File not found: ${path}` : `Could not read ${path}: ${e?.message ?? e}`, 422);
  }
}
export async function localRevision(path: string): Promise<string> {
  const f = await fs();
  try {
    const st = await f.stat(path);
    return `${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch (e: any) {
    throw new SourceError("file_unreadable", e?.code === "ENOENT" ? `File not found: ${path}` : `Could not read ${path}`, 422);
  }
}

/** Atomic replace: write a temp file next to the target, then rename over it. */
export async function writeLocalFileAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const f = await fs();
  const tmp = `${path}.${Date.now().toString(36)}.tmp`;
  try {
    await f.writeFile(tmp, bytes);
    await f.rename(tmp, path);
  } catch (e: any) {
    await f.unlink(tmp).catch(() => undefined);
    throw new SourceError("file_unwritable", `Could not write ${path}: ${e?.code === "EBUSY" || e?.code === "EPERM" ? "the file is open in another program. Close it and try again." : (e?.message ?? e)}`, 409);
  }
}

/** True when this runtime can read local files (Node). Never throws. */
export async function localFilesAvailable(): Promise<boolean> {
  try { await fs(); return true; } catch { return false; }
}
