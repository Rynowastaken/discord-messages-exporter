/** Read-only directory listing for the in-app export-folder picker. */
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface DirectoryEntry {
  name: string;
  path: string;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  home: string;
  entries: DirectoryEntry[];
  truncated: boolean;
  error: string | null;
}

function expandPath(input: string): string {
  const trimmed = input.trim();
  if (trimmed.includes("\0")) {
    throw new Error("Invalid path.");
  }
  if (!trimmed || trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  if (!isAbsolute(trimmed)) {
    return resolve(homedir(), trimmed);
  }
  return resolve(trimmed);
}

export async function listDirectories(input: string): Promise<DirectoryListing> {
  const home = homedir();
  let path: string;
  try {
    path = expandPath(input);
  } catch {
    return {
      path: home,
      parent: dirname(home) === home ? null : dirname(home),
      home,
      entries: [],
      truncated: false,
      error: "Invalid folder path.",
    };
  }
  const listing: DirectoryListing = {
    path,
    parent: dirname(path) === path ? null : dirname(path),
    home,
    entries: [],
    truncated: false,
    error: null,
  };
  try {
    const resolvedPath = await realpath(path);
    const info = await stat(resolvedPath);
    if (!info.isDirectory()) {
      return { ...listing, error: "That path is a file, not a folder." };
    }
    const entries = await readdir(resolvedPath, { withFileTypes: true });
    const directories = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        name: entry.name,
        path: join(resolvedPath, entry.name),
      }))
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
      );
    return {
      ...listing,
      path: resolvedPath,
      parent: dirname(resolvedPath) === resolvedPath ? null : dirname(resolvedPath),
      entries: directories.slice(0, 500),
      truncated: directories.length > 500,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      ...listing,
      error:
        code === "ENOENT"
          ? "That folder does not exist."
          : code === "EACCES" || code === "EPERM"
            ? "Permission denied for that folder."
            : code === "ENOTDIR"
              ? "That path is a file, not a folder."
              : "Could not read that folder.",
    };
  }
}
