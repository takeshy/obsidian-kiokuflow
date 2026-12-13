// Behavioural tests for batch conflict resolution.
//
// The interesting properties are not just "the right bytes land on disk" but
// "how much work did it take" — resolving N conflicts used to cost ~7N Drive
// round trips and N full vault walks.

import { describe, it, expect, beforeEach, vi } from "vitest";
import { MarkdownView, type App } from "obsidian";

vi.mock("../src/core/googleDrive", async () => {
  const { createFakeDrive } = await import("./helpers/fakeDrive");
  return createFakeDrive();
});

vi.mock("../src/core/googleDriveAuth", () => ({
  decodeBackupToken: vi.fn(),
  fetchEncryptedAuth: vi.fn(),
  decryptAuthData: vi.fn(),
  refreshAccessToken: vi.fn(),
  getValidSessionTokens: vi.fn(async (tokens: unknown) => tokens),
}));

import * as driveModule from "../src/core/googleDrive";
import { DriveSyncManager } from "../src/core/driveSync";
import {
  getConflictBackupFolder,
  getLocalMetaPath,
  type LocalDriveSyncMeta,
} from "../src/core/driveSyncMeta";
import { SYNC_META_FILE_NAME, type SyncMeta, type ConflictInfo } from "../src/core/syncDiff";
import { md5HashString } from "../src/core/driveSyncUtils";
import { FakeVault, createFakeApp } from "./helpers/fakeVault";
import type { FakeDriveState } from "./helpers/fakeDrive";

const fake = driveModule as unknown as {
  __state: FakeDriveState;
  __put: (name: string, content: string, id?: string) => { id: string };
};

const META_FILE_ID = "meta-file";

interface Fixture {
  manager: DriveSyncManager;
  vault: FakeVault;
  state: FakeDriveState;
  app: ReturnType<typeof createFakeApp>;
}

interface ConflictSpec {
  path: string;
  local: string;
  remote: string;
  /** Remote side deleted the file: it stays out of the remote metadata. */
  editDelete?: boolean;
}

/**
 * Build a manager with `files` in conflict: each path exists locally with
 * `local` content and remotely with `remote` content, and the local metadata
 * records a checksum that matches neither, exactly as a real conflict does.
 */
function setup(files: ConflictSpec[], historyEnabled = false): Fixture {
  fake.__state.files.clear();
  fake.__state.contents.clear();
  fake.__state.failFileIds.clear();
  fake.__state.failUpdateFileIds.clear();
  fake.__state.onReadFile = undefined;
  fake.__state.reset();
  fake.__state.nextId = 1;

  const vault = new FakeVault();
  const remoteMeta: SyncMeta = { lastUpdatedAt: "2026-08-01T00:00:00.000Z", files: {} };
  const localMeta: LocalDriveSyncMeta = { lastUpdatedAt: "", files: {}, pathToId: {} };
  const conflicts: ConflictInfo[] = [];

  for (const { path, local, remote, editDelete } of files) {
    vault.setFile(path, local);
    const driveFile = fake.__put(path, remote);

    if (!editDelete) {
      remoteMeta.files[driveFile.id] = {
        name: path,
        mimeType: "text/markdown",
        md5Checksum: md5HashString(remote),
        modifiedTime: "2026-08-01T00:00:00.000Z",
      };
    }
    localMeta.pathToId[path] = driveFile.id;
    localMeta.files[driveFile.id] = {
      md5Checksum: md5HashString(`${local}-stale-base`),
      modifiedTime: "2026-07-01T00:00:00.000Z",
      name: path,
    };
    conflicts.push({
      fileId: driveFile.id,
      fileName: path,
      localChecksum: md5HashString(local),
      remoteChecksum: md5HashString(remote),
      localModifiedTime: "2026-08-02T00:00:00.000Z",
      remoteModifiedTime: "2026-08-01T00:00:00.000Z",
      isEditDelete: editDelete,
    });
  }

  vault.setFile(getLocalMetaPath(), JSON.stringify(localMeta));
  // The remote metadata document lives on Drive like any other file.
  fake.__state.files.set(META_FILE_ID, {
    id: META_FILE_ID,
    name: SYNC_META_FILE_NAME,
    mimeType: "application/json",
  });
  fake.__state.contents.set(META_FILE_ID, JSON.stringify(remoteMeta));

  const plugin = {
    settings: { editHistory: { enabled: historyEnabled, diff: { contextLines: 3 } }, driveSync: { enabled: true, excludePatterns: [], encryptedAuth: {} } },
    saveSettings: vi.fn(async () => undefined),
  };
  const app = createFakeApp(vault);
  const manager = new DriveSyncManager(app as unknown as App, plugin as never);
  manager.conflicts = conflicts;
  manager.syncStatus = "conflict";

  // Unlock without going through the password flow.
  (manager as unknown as { sessionTokens: unknown }).sessionTokens = {
    accessToken: "token",
    rootFolderId: "root",
  };
  // pull() re-syncs the whole vault; it is out of scope here and covered by its
  // own code path, so assert it was requested rather than running it.
  vi.spyOn(manager, "pull").mockResolvedValue(undefined);

  vault.resetCounters();
  fake.__state.reset();
  return { manager, vault, state: fake.__state, app };
}

const backups = (vault: FakeVault) => vault.pathsUnder(getConflictBackupFolder());
const readLocalMeta = (vault: FakeVault): LocalDriveSyncMeta =>
  JSON.parse(vault.getFile(getLocalMetaPath())!);
/** Writes of the Drive-side _sync-meta.json document. */
const remoteMetaWrites = (state: FakeDriveState) =>
  state.calls.filter((c) => c.fn === "updateFile" && c.args[1] === META_FILE_ID).length;

const manyFiles = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    path: `notes/f${i}.md`,
    local: `local ${i}`,
    remote: `remote ${i}`,
  }));

describe("resolveConflicts — keep remote", () => {
  let fixture: Fixture;
  beforeEach(() => {
    fixture = setup(manyFiles(12));
  });

  it("downloads remote content and backs up the discarded local copy", async () => {
    const { manager, vault } = fixture;
    const result = await manager.resolveConflicts(
      manager.conflicts.map((c) => c.fileId),
      "remote"
    );

    expect(result).toEqual({ resolved: 12, failed: 0 });
    expect(vault.getFile("notes/f0.md")).toBe("remote 0");
    expect(vault.getFile("notes/f11.md")).toBe("remote 11");

    const saved = backups(vault);
    expect(saved).toHaveLength(12);
    expect(saved.map((p) => vault.getFile(p)).sort()).toEqual(
      manyFiles(12).map((f) => f.local).sort()
    );
  });

  it("never writes the remote metadata document, because it never mutates it", async () => {
    const { manager, state } = fixture;
    await manager.resolveConflicts(manager.conflicts.map((c) => c.fileId), "remote");

    expect(remoteMetaWrites(state)).toBe(0);
    // It is read exactly once for the whole batch, not once per file.
    expect(state.countCalls("findFilesByExactName")).toBe(1);
    expect(state.calls.filter((c) => c.fn === "readFile" && c.args[1] === META_FILE_ID)).toHaveLength(1);
  });

  it("writes the local metadata once for the whole batch", async () => {
    const { manager, vault } = fixture;
    const metaPath = getLocalMetaPath();
    let metaWrites = 0;
    const realWrite = vault.adapter.write;
    vault.adapter.write = async (path: string, content: string) => {
      if (path === metaPath) metaWrites++;
      return realWrite(path, content);
    };

    await manager.resolveConflicts(manager.conflicts.map((c) => c.fileId), "remote");
    expect(metaWrites).toBe(1);
  });

  it("does not walk the whole vault — it stats only the paths it touched", async () => {
    const { manager, vault } = fixture;
    // A full walk would list every folder; 12 files means 12 touched paths.
    await manager.resolveConflicts(manager.conflicts.map((c) => c.fileId), "remote");

    expect(vault.counters.list).toBe(0);
    expect(vault.counters.stat).toBeLessThanOrEqual(12);
  });

  it("runs the per-item Drive work in parallel batches", async () => {
    const { manager, state } = fixture;
    await manager.resolveConflicts(manager.conflicts.map((c) => c.fileId), "remote");

    // CONCURRENCY is 5; serial execution would peak at 1.
    expect(state.maxConcurrent).toBeGreaterThan(1);
    expect(state.maxConcurrent).toBeLessThanOrEqual(5);
  });

  it("adopts the remote entry in local metadata", async () => {
    const { manager, vault } = fixture;
    const fileId = manager.conflicts[0].fileId;
    await manager.resolveConflicts(manager.conflicts.map((c) => c.fileId), "remote");

    const meta = readLocalMeta(vault);
    expect(meta.pathToId["notes/f0.md"]).toBe(fileId);
    expect(meta.files[fileId].md5Checksum).toBe(md5HashString("remote 0"));
    expect(meta.files[fileId].localMtime).toBeGreaterThan(0);
  });

  it("clears the conflict list and requests a pull once everything is resolved", async () => {
    const { manager } = fixture;
    await manager.resolveConflicts(manager.conflicts.map((c) => c.fileId), "remote");

    expect(manager.conflicts).toEqual([]);
    expect(manager.pull).toHaveBeenCalledTimes(1);
  });
});

function mergeFixture(open: boolean, initial = "local 0") {
  const fixture = setup(manyFiles(1));
  const { app, manager, vault } = fixture;
  const { fileId, fileName } = manager.conflicts[0];
  const undo: string[] = [];
  let text = initial;
  const transaction = vi.fn(({ changes }: { changes: { text: string }[] }) => {
    undo.push(text);
    text = changes[0].text;
  });
  const view = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, {
    file: vault.getAbstractFileByPath(fileName), getMode: () => "source",
    editor: { getValue: () => text, lastLine: () => 0, getLine: () => text, transaction },
    save: async () => vault.setFile(fileName, text),
  });
  const leaf = { view: open ? view : null, setViewState: vi.fn(async () => { leaf.view = view; }) };
  Object.assign(app, { workspace: {
    getLeavesOfType: () => open ? [leaf] : [], getLeaf: () => leaf, setActiveLeaf: vi.fn(),
  } });
  const merge = { local: "local 0", remote: "remote 0", content: "merged", automatic: false };
  return { ...fixture, fileName, fileId, leaf, transaction, undo,
    resolve: () => manager.resolveConflicts([fileId], "local", undefined, merge) };
}

it.each([true, false])("merges through one undoable editor change without backup files (open: %s)", async open => {
  const f = mergeFixture(open);
  expect(await f.resolve()).toEqual({ resolved: 1, failed: 0 });
  expect(f.leaf.setViewState).toHaveBeenCalledTimes(open ? 0 : 1);
  expect(f.transaction).toHaveBeenCalledTimes(1);
  expect(f.transaction).toHaveBeenCalledWith({ changes: [{
    from: { line: 0, ch: 0 }, to: { line: 0, ch: 7 }, text: "merged",
  }] }, "kiokuflow-merge");
  expect(f.undo).toEqual(["local 0"]);
  expect(f.state.contents.get(f.fileId)).toBe("merged");
  expect(f.vault.getFile(f.fileName)).toBe("merged");
  expect(backups(f.vault)).toEqual([]);
});

it("does not upload over unsaved edits in an open tab", async () => {
  const f = mergeFixture(true, "unsaved edit");
  expect(await f.resolve()).toEqual({ resolved: 0, failed: 1 });
  expect(f.state.contents.get(f.fileId)).toBe("remote 0");
  expect(f.transaction).not.toHaveBeenCalled();
});

describe("resolveConflicts — keep local", () => {
  it("uploads local content, backs up the remote copy, and writes remote meta once", async () => {
    const { manager, vault, state } = setup(manyFiles(8));
    const ids = manager.conflicts.map((c) => c.fileId);
    const result = await manager.resolveConflicts(ids, "local");

    expect(result).toEqual({ resolved: 8, failed: 0 });
    expect(state.contents.get(ids[0])).toBe("local 0");
    expect(state.contents.get(ids[7])).toBe("local 7");
    // One content upload per file, on top of the single metadata write.
    expect(state.countCalls("updateFile") - remoteMetaWrites(state)).toBe(8);

    // The discarded remote content is what gets backed up here.
    expect(backups(vault).map((p) => vault.getFile(p)).sort()).toEqual(
      manyFiles(8).map((f) => f.remote).sort()
    );

    // remoteMeta *is* mutated in this direction, but written only at the end.
    expect(remoteMetaWrites(state)).toBe(1);
  });
});

describe("resolveConflicts — identical content shortcut", () => {
  it("skips the backup and the transfer when the file already matches remote", async () => {
    // Same bytes on both sides: a false conflict from stale metadata.
    const { manager, vault, state } = setup([
      { path: "notes/same.md", local: "identical", remote: "identical" },
    ]);

    const fileId = manager.conflicts[0].fileId;
    const result = await manager.resolveConflicts([fileId], "remote");

    expect(result).toEqual({ resolved: 1, failed: 0 });
    expect(backups(vault)).toHaveLength(0);
    expect(state.countCalls("readFile")).toBe(1); // the metadata document only
    expect(state.countCalls("readFileRaw")).toBe(0);
    expect(remoteMetaWrites(state)).toBe(0);

    // Metadata still adopts the remote entry, so it stops looking like a conflict.
    const meta = readLocalMeta(vault);
    expect(meta.files[fileId].md5Checksum).toBe(md5HashString("identical"));
  });

  it("applies to the keep-local direction too", async () => {
    const { manager, state } = setup([
      { path: "notes/same.md", local: "identical", remote: "identical" },
    ]);

    await manager.resolveConflicts([manager.conflicts[0].fileId], "local");
    expect(state.countCalls("updateFile") - remoteMetaWrites(state)).toBe(0);
    expect(remoteMetaWrites(state)).toBe(0);
  });
});

describe("resolveConflicts — edit/delete conflicts", () => {
  const deleted = { path: "notes/gone.md", local: "local edit", remote: "", editDelete: true };

  it("accepting the delete backs the file up before trashing it", async () => {
    const { manager, vault, state } = setup([deleted]);
    const fileId = manager.conflicts[0].fileId;

    const result = await manager.resolveConflicts([fileId], "remote");

    expect(result).toEqual({ resolved: 1, failed: 0 });
    expect(vault.has("notes/gone.md")).toBe(false);
    expect(vault.trashed).toContain("notes/gone.md");
    expect(backups(vault).map((p) => vault.getFile(p))).toEqual(["local edit"]);

    const meta = readLocalMeta(vault);
    expect(meta.pathToId["notes/gone.md"]).toBeUndefined();
    expect(meta.files[fileId]).toBeUndefined();

    // This direction does mutate remote meta, so it is written exactly once.
    expect(remoteMetaWrites(state)).toBe(1);
  });

  it("keeping the local file re-uploads it under a new Drive id", async () => {
    const { manager, vault, state } = setup([deleted]);
    const oldId = manager.conflicts[0].fileId;

    await manager.resolveConflicts([oldId], "local");

    expect(state.countCalls("createFile")).toBe(1);
    const meta = readLocalMeta(vault);
    const newId = meta.pathToId["notes/gone.md"];
    expect(newId).toBeDefined();
    expect(newId).not.toBe(oldId);
    expect(vault.getFile("notes/gone.md")).toBe("local edit");
  });

  it("resolves a mixed batch of edit/delete and normal conflicts", async () => {
    const { manager, vault, state } = setup([
      ...manyFiles(3),
      deleted,
      { path: "notes/also-gone.md", local: "another edit", remote: "", editDelete: true },
    ]);

    const result = await manager.resolveConflicts(
      manager.conflicts.map((c) => c.fileId),
      "remote"
    );

    expect(result).toEqual({ resolved: 5, failed: 0 });

    // Normal conflicts took the remote content...
    expect(vault.getFile("notes/f0.md")).toBe("remote 0");
    expect(vault.getFile("notes/f2.md")).toBe("remote 2");
    // ...and the remotely-deleted ones are gone locally, but backed up first.
    expect(vault.has("notes/gone.md")).toBe(false);
    expect(vault.has("notes/also-gone.md")).toBe(false);
    expect(backups(vault).map((p) => vault.getFile(p)).sort()).toEqual(
      ["another edit", "local 0", "local 1", "local 2", "local edit"]
    );

    // Two edit/delete items dirtied the remote meta, so it is written — once.
    expect(remoteMetaWrites(state)).toBe(1);

    const meta = readLocalMeta(vault);
    expect(meta.pathToId["notes/gone.md"]).toBeUndefined();
    expect(meta.pathToId["notes/f0.md"]).toBeDefined();
  });
});

describe("resolveConflicts — pending remote deletions", () => {
  // pull() surfaces conflicts and returns before applying any remote
  // deletions. Resolving the conflicts must not orphan those files: their
  // local metadata has to survive so the follow-up pull can still see them
  // as remotely deleted and remove them from disk. Dropping the entries
  // leaves the file on disk untracked — never deleted, and re-uploaded to
  // Drive as a brand-new file on the next push.
  it("keeps a remotely deleted file tracked so the follow-up pull can delete it", async () => {
    const { manager, vault } = setup(manyFiles(2));

    // notes/removed.md was deleted on remote: still on disk and tracked in
    // local meta, but absent from the remote metadata document.
    const localMeta = readLocalMeta(vault);
    vault.setFile("notes/removed.md", "doomed content");
    localMeta.pathToId["notes/removed.md"] = "removed-id";
    localMeta.files["removed-id"] = {
      md5Checksum: md5HashString("doomed content"),
      modifiedTime: "2026-07-01T00:00:00.000Z",
      name: "notes/removed.md",
    };
    vault.setFile(getLocalMetaPath(), JSON.stringify(localMeta));

    const result = await manager.resolveConflicts(
      manager.conflicts.map((c) => c.fileId),
      "remote"
    );
    expect(result).toEqual({ resolved: 2, failed: 0 });

    // Applying the deletion is pull's job; resolution must leave it visible.
    const meta = readLocalMeta(vault);
    expect(meta.pathToId["notes/removed.md"]).toBe("removed-id");
    expect(meta.files["removed-id"]).toBeDefined();
    expect(vault.has("notes/removed.md")).toBe(true);
    expect(manager.pull).toHaveBeenCalledTimes(1);
  });
});

describe("resolveConflicts — pending remote renames", () => {
  it("keeps the old local path tracked until pull applies an unrelated remote move", async () => {
    const { manager, vault } = setup(manyFiles(1));
    const oldPath = "kakeratta-basic.md";
    const newPath = "promotions/kakeratta/kakeratta-basic.md";
    const content = "unchanged article";
    vault.setFile(oldPath, content);
    const moved = fake.__put(newPath, content, "moved-id");
    const localMeta = readLocalMeta(vault);
    localMeta.pathToId[oldPath] = moved.id;
    localMeta.files[moved.id] = {
      name: oldPath,
      md5Checksum: md5HashString(content),
      modifiedTime: "2026-07-01T00:00:00.000Z",
    };
    vault.setFile(getLocalMetaPath(), JSON.stringify(localMeta));
    const remoteMeta = JSON.parse(fake.__state.contents.get(META_FILE_ID) as string) as SyncMeta;
    remoteMeta.files[moved.id] = {
      name: newPath, mimeType: "text/markdown",
      md5Checksum: md5HashString(content), modifiedTime: "2026-08-01T00:00:00.000Z",
    };
    fake.__state.contents.set(META_FILE_ID, JSON.stringify(remoteMeta));

    await manager.resolveConflicts(manager.conflicts.map(c => c.fileId), "remote");

    const meta = readLocalMeta(vault);
    expect(meta.pathToId[oldPath]).toBe(moved.id);
    expect(meta.pathToId[newPath]).toBeUndefined();
    expect(meta.files[moved.id]).toEqual(localMeta.files[moved.id]);
    expect(vault.has(oldPath)).toBe(true);

    // After resolution, the move must still be visible to pull, and the old
    // copy must never appear as a brand-new upload.
    const reader = manager as unknown as { readReconciledRemoteMeta: () => Promise<SyncMeta> };
    vi.spyOn(reader, "readReconciledRemoteMeta").mockResolvedValue(remoteMeta);
    const push = await manager.computeSyncFileList("push");
    expect(push.files.some(file => file.name === oldPath)).toBe(false);
    expect(push.hasRemoteChanges).toBe(true);
    const pull = await manager.computeSyncFileList("pull");
    expect(pull.files.some(file => file.id === moved.id)).toBe(true);
  });
});

describe("resolveConflicts — failure handling", () => {
  it("keeps conflicts unresolved when metadata persistence fails", async () => {
    const { manager, state } = setup(manyFiles(2));
    const ids = manager.conflicts.map((c) => c.fileId);
    state.failUpdateFileIds.add(META_FILE_ID);

    const result = await manager.resolveConflicts(ids, "local");

    expect(result).toEqual({ resolved: 0, failed: 2 });
    expect(manager.conflicts.map((c) => c.fileId)).toEqual(ids);
    expect(manager.pull).not.toHaveBeenCalled();
  });

  it("merges a concurrent metadata entry before saving the batch", async () => {
    const { manager, state } = setup(manyFiles(1));
    state.onReadFile = (fileId, readCount) => {
      if (fileId !== META_FILE_ID || readCount !== 2) return;
      const meta = JSON.parse(state.contents.get(META_FILE_ID) as string) as SyncMeta;
      meta.files.concurrent = {
        name: "notes/concurrent.md", mimeType: "text/markdown",
        md5Checksum: "external", modifiedTime: "2026-08-11T00:00:00.000Z",
      };
      state.contents.set(META_FILE_ID, JSON.stringify(meta));
    };

    await manager.resolveConflicts(manager.conflicts.map((c) => c.fileId), "local");

    const written = JSON.parse(state.contents.get(META_FILE_ID) as string) as SyncMeta;
    expect(written.files.concurrent?.name).toBe("notes/concurrent.md");
  });

  it("persists the items that succeeded when one file fails", async () => {
    const { manager, vault, state } = setup(manyFiles(6));
    const ids = manager.conflicts.map((c) => c.fileId);
    const doomed = ids[2];
    state.failFileIds.add(doomed);

    const result = await manager.resolveConflicts(ids, "remote");

    expect(result).toEqual({ resolved: 5, failed: 1 });

    // The failed item is the only one still listed, and no pull was triggered.
    expect(manager.conflicts.map((c) => c.fileId)).toEqual([doomed]);
    expect(manager.pull).not.toHaveBeenCalled();

    // Everything that did succeed is on disk *and* recorded in metadata.
    const meta = readLocalMeta(vault);
    for (const id of ids.filter((i) => i !== doomed)) {
      expect(meta.files[id].md5Checksum).toBe(
        md5HashString(state.contents.get(id) as string)
      );
    }
  });

  it("reports unknown file ids as failures without throwing", async () => {
    const { manager } = setup(manyFiles(2));
    const result = await manager.resolveConflicts(
      [...manager.conflicts.map((c) => c.fileId), "does-not-exist"],
      "remote"
    );

    expect(result).toEqual({ resolved: 2, failed: 1 });
  });

  it("refuses to start while another sync holds the lock", async () => {
    const { manager } = setup(manyFiles(2));
    (manager as unknown as { syncLock: boolean }).syncLock = true;

    const result = await manager.resolveConflicts(
      manager.conflicts.map((c) => c.fileId),
      "remote"
    );

    expect(result).toEqual({ resolved: 0, failed: 2 });
    expect(manager.conflicts).toHaveLength(2);
  });

  it("returns immediately for an empty batch", async () => {
    const { manager, state } = setup(manyFiles(2));
    const result = await manager.resolveConflicts([], "remote");

    expect(result).toEqual({ resolved: 0, failed: 0 });
    expect(state.calls).toHaveLength(0);
  });
});

describe("resolveConflicts — cost scales with batch size, not per file", () => {
  it("reads and writes metadata a fixed number of times regardless of N", async () => {
    const counts: number[] = [];
    for (const n of [2, 20]) {
      const { manager, state } = setup(manyFiles(n));
      await manager.resolveConflicts(manager.conflicts.map((c) => c.fileId), "remote");
      counts.push(state.countCalls("findFilesByExactName"));
    }

    // One metadata lookup per batch, whether it is 2 files or 20.
    expect(counts).toEqual([1, 1]);
  });
});

describe("resolveConflicts — background Drive history", () => {
  const history = (manager: DriveSyncManager) => (manager as unknown as { historyQueue: Promise<void> }).historyQueue;
  const resolve = (manager: DriveSyncManager) => manager.resolveConflicts(manager.conflicts.map(c => c.fileId), "local");

  it("finishes before history, then removes only unchanged backups after writing web-compatible diffs", async () => {
    const { manager, vault, state } = setup(manyFiles(2), true);
    let resume!: () => void;
    const gate = new Promise<void>(done => { resume = done; });
    const spy = vi.spyOn(driveModule, "ensureSubFolder").mockImplementationOnce(async () => {
      await gate;
      return "history";
    });
    try {
      expect(await resolve(manager)).toEqual({ resolved: 2, failed: 0 });
      expect(backups(vault)).toHaveLength(2);
      vault.setFile(backups(vault)[0], "edited backup");
    } finally {
      resume();
      await history(manager);
      spy.mockRestore();
    }
    expect(backups(vault).map(p => vault.getFile(p))).toEqual(["edited backup"]);
    const file = [...state.files.values()].find(f => f.name === "notes%2Ff0.md.history.json")!;
    const saved = JSON.parse(state.contents.get(file.id) as string);
    expect(saved.path).toBe("notes/f0.md");
    expect(saved.entries[0].diff).toContain("-remote 0");
    expect(saved.entries[0].diff).toContain("+local 0");
    expect(state.countCalls("listFiles")).toBe(1);
  });

  it("isolates failed and corrupt histories and preserves binary backups", async () => {
    const { manager, vault, state } = setup([...manyFiles(3), { path: "a.png", local: "L", remote: "R" }], true);
    const broken = fake.__put("notes%2Ff0.md.history.json", "bad json");
    const failed = fake.__put("notes%2Ff1.md.history.json", JSON.stringify({ version: 1, path: "notes/f1.md", entries: [] }));
    state.failUpdateFileIds.add(failed.id);
    expect(await resolve(manager)).toEqual({ resolved: 4, failed: 0 });
    await history(manager);
    expect(state.contents.get(broken.id)).toBe("bad json");
    expect(backups(vault)).toHaveLength(3);
    expect(backups(vault).some(p => p.endsWith(".png"))).toBe(true);
    expect([...state.files.values()].some(f => f.name === "a.png.history.json")).toBe(false);
  });

  it("leaves a newer Drive edit untouched if the registry is stale", async () => {
    const { manager, state } = setup(manyFiles(1), true);
    const id = manager.conflicts[0].fileId;
    state.contents.set(id, "edited on another device");
    expect(await resolve(manager)).toEqual({ resolved: 0, failed: 1 });
    expect(state.contents.get(id)).toBe("edited on another device");
    expect(state.countCalls("updateFile")).toBe(0);
  });

  it("keeps slashes, hyphens and literal percent escapes distinct", async () => {
    const { manager, vault, state } = setup(["a/b.md", "a-b.md", "a%2Fb.md"].map(path => ({
      path, local: "L", remote: "R",
    })), true);
    await resolve(manager);
    await history(manager);
    expect(backups(vault)).toHaveLength(0);
    const names = [...state.files.values()].map(f => f.name).filter(n => n.endsWith(".history.json"));
    expect(names.sort()).toEqual(["a%252Fb.md.history.json", "a%2Fb.md.history.json", "a-b.md.history.json"]);
  });

  it("does not upload the discarded local version when keeping remote", async () => {
    const { manager, vault, state } = setup(manyFiles(1), true);
    await manager.resolveConflicts([manager.conflicts[0].fileId], "remote");
    await history(manager);
    expect(backups(vault).map(p => vault.getFile(p))).toEqual(["local 0"]);
    expect(state.countCalls("ensureSubFolder")).toBe(0);
    expect(state.countCalls("updateFile")).toBe(0);
  });
});
