// Standalone helpers shared by the clients that track a filesystem by Drive ID.
type Entry = { name?: string; md5Checksum: string };
type Tracking<T extends Entry> = { files: Record<string, T>; pathToId: Record<string, string> };

/**
 * When Drive replaces a file at the same path, compare against the original
 * synchronized checksum under its new ID. Never infer identity for an existing
 * ID moving onto another file, or for ambiguous paths.
 */
export function rebindReplacements<T extends Entry, S extends Tracking<T>>(
  baseline: S, remote: Record<string, { name: string }>, foldCase = false,
): S {
  const key = (path: string) => foldCase ? path.toLowerCase() : path;
  const incoming = new Map<string, string | null>();
  for (const [id, file] of Object.entries(remote)) {
    const path = key(file.name);
    incoming.set(path, incoming.has(path) || baseline.files[id] ? null : id);
  }
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  for (const path of Object.keys(baseline.pathToId)) {
    if (seen.has(key(path))) duplicate.add(key(path));
    seen.add(key(path));
  }
  let result = baseline;
  for (const [path, oldId] of Object.entries(baseline.pathToId)) {
    const id = incoming.get(key(path));
    const previous = baseline.files[oldId];
    if (!id || !previous || remote[oldId] || duplicate.has(key(path))) continue;
    if (result === baseline) result = { ...baseline, files: { ...baseline.files }, pathToId: { ...baseline.pathToId } };
    delete result.files[oldId];
    result.files[id] = previous;
    result.pathToId[path] = id;
  }
  return result;
}

/** An independently occupied destination cannot safely be resolved as an edit of the source. */
export function occupiedRenameTargets(
  moves: Iterable<readonly [string, string]>, occupied: Iterable<string>, foldCase = false,
): Set<string> {
  const key = (path: string) => foldCase ? path.toLowerCase() : path;
  const paths = new Set(Array.from(occupied, key));
  const blocked = new Set<string>();
  for (const [from, to] of moves) {
    if (key(from) !== key(to) && paths.has(key(to))) blocked.add(to);
  }
  return blocked;
}
