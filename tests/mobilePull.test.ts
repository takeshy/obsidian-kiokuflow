import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { App, RequestUrlParam } from "obsidian";
import type { KiokuflowPlugin } from "../src/plugin";
import { DEFAULT_SETTINGS } from "../src/types";
import { FakeVault, createFakeApp } from "./helpers/fakeVault";
import { Platform } from "./stubs/obsidian";
import { DriveSyncManager } from "../src/core/driveSync";

const request = vi.hoisted(() => vi.fn());
vi.mock("obsidian", async importOriginal => ({ ...await importOriginal<typeof import("obsidian")>(), requestUrl: request }));
vi.mock("../src/core/googleDriveAuth", () => ({ getValidSessionTokens: async (tokens: unknown) => tokens }));

const MiB = 1024 * 1024;
const md5 = (data: ArrayBuffer) => createHash("md5").update(new Uint8Array(data)).digest("hex");
afterEach(() => {
  Platform.isMobile = false;
  request.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mobilePull(size: number, count = 1, corrupt = false) {
  Platform.isMobile = true;
  const vault = new FakeVault();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  const writes: number[] = [];
  const write = vault.adapter.writeBinary;
  vi.spyOn(vault.adapter, "writeBinary").mockImplementation(async (path, data) => {
    writes.push(data.byteLength);
    await write(path, data);
  });
  Object.assign(vault.adapter, {
    getResourcePath: (path: string) => "app://vault/" + path,
    appendBinary: async (path: string, data: ArrayBuffer) => {
      writes.push(data.byteLength);
      const old = await vault.adapter.readBinary(path);
      const next = new Uint8Array(old.byteLength + data.byteLength);
      next.set(new Uint8Array(old));
      next.set(new Uint8Array(data), old.byteLength);
      vault.setFile(path, next.buffer);
    },
  });
  const app = createFakeApp(vault) as unknown as App;
  const plugin = { settings: { ...DEFAULT_SETTINGS, driveSync: { ...DEFAULT_SETTINGS.driveSync, enabled: true } } } as unknown as KiokuflowPlugin;
  const manager = new DriveSyncManager(app, plugin);
  Object.assign(manager, { sessionTokens: { accessToken: "access", rootFolderId: "root" } });

  const bytes = new Uint8Array(size).fill(255);
  bytes[size - 1] = 0;
  const checksum = md5(bytes.buffer);
  const files = Array.from({ length: count }, (_, i) => ({
    id: String(i), name: `movie${i}.mp4`, mimeType: "video/mp4", modifiedTime: "2026-01-01", md5Checksum: checksum,
  }));
  // Legacy registry omits size. The live Drive listing has it.
  const meta = { lastUpdatedAt: "2026-01-01", files: Object.fromEntries(files.map(f => [f.id, f])) };
  const ranges: string[] = [];
  request.mockImplementation(async ({ url, method, headers }: RequestUrlParam) => {
    const { pathname, searchParams } = new URL(url);
    if (method !== "GET") throw new Error("Unexpected remote write");
    if (searchParams.has("q")) {
      const listing = searchParams.get("q")!.includes("_sync-meta.json")
        ? [{ id: "meta", name: "_sync-meta.json" }]
        : files.map(f => ({ ...f, size: String(size) }));
      return { status: 200, json: { files: listing } };
    }
    if (pathname.endsWith("/meta")) return { status: 200, text: JSON.stringify(meta) };
    if (!headers?.Range) throw new Error("Unbounded media download");
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range)!;
    ranges.push(pathname.split("/").pop()!);
    const part = bytes.slice(Number(start), Number(end) + 1);
    if (corrupt) part[0] ^= 1;
    return { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${size}` }, arrayBuffer: part.buffer };
  });
  return { manager, vault, ranges, writes, checksum, files };
}

it("pulls and rechecks a large MP4 when the registry omits size and the WebView cannot stream", async () => {
  const { manager, vault, writes, checksum, ranges } = mobilePull(20 * MiB + 7);
  const preview = await manager.computeSyncFileList("pull");
  await manager.pull(undefined, preview.revision);
  expect(manager.lastError).toBeNull();
  expect(md5(await vault.adapter.readBinary("movie0.mp4"))).toBe(checksum);
  expect(Math.max(...writes)).toBe(4 * MiB);
  expect(vault.pathsUnder("KiokuFlow/.transfer-")).toEqual([]);

  const transfers = ranges.length;
  vault.resetCounters();
  const repeat = await manager.computeSyncFileList("pull");
  expect(repeat.files).toEqual([]);
  await manager.pull(undefined, repeat.revision);
  expect(manager.lastError).toBeNull();
  expect(manager.syncStatus).toBe("idle");
  expect(vault.counters.readBinary).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
  expect(ranges).toHaveLength(transfers);
  expect((await manager.computeSyncFileList("push")).files).toEqual([]);
  expect(vault.counters.readBinary).toBe(1);
});

it("checks the actual MP4 before pulling a changed remote even with identical local stats", async () => {
  const size = 20 * MiB + 3;
  const { manager, vault, ranges, files } = mobilePull(size);
  const path = files[0].name;
  vault.setFile(path, new ArrayBuffer(size));
  const { mtime } = (await vault.adapter.stat(path))!;
  vault.setFile("KiokuFlow/drive-sync-meta.json", JSON.stringify({
    checksumCacheVersion: 1, lastUpdatedAt: "old", pathToId: { [path]: "0" },
    files: { "0": { name: path, md5Checksum: "a".repeat(32), localMtime: mtime, localSize: size, modifiedTime: "old" } },
  }));
  await manager.pull();
  expect(manager.syncStatus).toBe("conflict");
  expect(vault.counters.readBinary).toBeGreaterThan(0);
  expect(ranges).toEqual([]);
});

it("limits mobile full pull to one large video at a time", async () => {
  const { manager, ranges } = mobilePull(20 * MiB + 17, 2);
  await manager.fullPull();
  expect(manager.lastError).toBeNull();
  expect(ranges).toEqual([...Array(6).fill("0"), ...Array(6).fill("1")]);
});

it("preserves the old MP4 and removes temporary data on a bad checksum", async () => {
  const { manager, vault } = mobilePull(20 * MiB + 1, 1, true);
  vault.setFile("movie0.mp4", "previous");
  await manager.fullPull();
  expect(manager.lastError).toContain("Drive file changed");
  expect(vault.getFile("movie0.mp4")).toBe("previous");
  expect(vault.pathsUnder("KiokuFlow/")).toEqual([]);
});
