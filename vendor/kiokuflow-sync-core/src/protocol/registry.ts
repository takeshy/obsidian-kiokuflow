// Compare persisted fields, including publish state. A Drive listing alone
// cannot detect another writer replacing _sync-meta.json with stale entries.
export function assertRegistrySnapshot(expected: { files: Record<string, object> }, actual: { files: Record<string, object> } | null): void {
  const canonical = (entry: object) => JSON.stringify(Object.entries(entry)
    .filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)));
  if (!actual || Object.keys(expected.files).length !== Object.keys(actual.files).length ||
      Object.entries(expected.files).some(([id, entry]) => !actual.files[id] || canonical(entry) !== canonical(actual.files[id]))) {
    throw new Error("Drive sync metadata changed during sync. Check changes and retry.");
  }
}
