/** Where a conversation works: a folder on one of the person's machines. */
export type Location = { machine: string; folder: string };

/** A folder pointed out by the person on a machine, with a brief note. */
export type NotedFolder = { path: string; note: string };

/**
 * A place work can start: a machine, the folder work starts in there, and what is known of it.
 */
export type Place = Location & {
  primary?: boolean;
  online: boolean;
  system?: string;
  host?: string;
  lastSeen?: number;
  about?: string;
  requirements?: string;
  folders?: NotedFolder[];
  found?: string;
  foundAt?: string;
};

/** Location formatted for logs/prompts: `mac:/path`. */
export const locationText = (location: Location): string => `${location.machine}:${location.folder}`;

/** Absolute path check: POSIX `/...`, Windows drive `C:\...` / `C:/...`, or UNC `\\...`. */
export function isRooted(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

/** Joins `base` and relative `path`, resolving `.` and `..` in `base`'s separator style. */
export function joinPath(base: string, path: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(base) || base.includes('\\');
  const separator = windows ? '\\' : '/';
  const root = windows ? (/^[A-Za-z]:/.exec(base)?.[0] ?? '') + separator : '/';
  const parts = base.slice(windows ? root.length : 0).split(/[\\/]/).filter(Boolean);
  for (const part of path.split(/[\\/]/)) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return root + parts.join(separator);
}
