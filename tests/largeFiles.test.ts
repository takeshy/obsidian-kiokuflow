import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { DataAdapter } from "obsidian";
import { Platform } from "./stubs/obsidian";
import { vaultMd5, withVaultReader, writeVaultChunks } from "../src/core/largeFiles";
import { DRIVE_CHUNK_BYTES } from "../vendor/kiokuflow-sync-core/src/drive/transfer";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(Platform, "isDesktopApp");
});

it("reads desktop files by offset without loading the entire vault file", async () => {
  Object.assign(Platform, {isDesktopApp:true});
  const adapter = {getFullPath: () => import.meta.filename} as unknown as DataAdapter;
  const data = await (await import("node:fs/promises")).readFile(import.meta.filename);
  expect(await vaultMd5(adapter, "test.ts", data.length)).toBe(createHash("md5").update(data).digest("hex"));
  await expect(vaultMd5(adapter, "test.ts", data.length + 1)).rejects.toThrow("Short local read");
});

it("reads uneven mobile stream chunks across an upload boundary", async () => {
  const parts = [new Uint8Array(3).fill(1), new Uint8Array(DRIVE_CHUNK_BYTES).fill(2), new Uint8Array([3])];
  const hash = createHash("md5");
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) { hash.update(part); controller.enqueue(part); }
      controller.close();
    },
  })));
  const adapter = {getResourcePath: () => "app://vault/test"} as unknown as DataAdapter;
  expect(await vaultMd5(adapter, "test", DRIVE_CHUNK_BYTES + 4)).toBe(hash.digest("hex"));
});

it.each(["404", "no body", "fetch error"])("uses Vault bytes if the mobile stream fails with %s", async failure => {
  const data = new Uint8Array(DRIVE_CHUNK_BYTES + 23).fill(237);
  data[DRIVE_CHUNK_BYTES] = 0;
  const readBinary = vi.fn(async () => data.buffer);
  const adapter = {
    getResourcePath: () => "app://vault/video.mp4", readBinary, stat: async () => ({ size: data.length }),
  } as unknown as DataAdapter;
  vi.stubGlobal("fetch", async () => {
    if (failure === "fetch error") throw new TypeError("Load failed");
    return new Response(null, { status: failure === "404" ? 404 : 200 });
  });
  expect(await vaultMd5(adapter, "video.mp4", data.length)).toBe(createHash("md5").update(data).digest("hex"));
  expect(readBinary).toHaveBeenCalledExactlyOnceWith("video.mp4");
});

it("tries a media range when a plain vault resource request fails", async () => {
  const data = new Uint8Array([255, 0, 7]);
  const adapter = { getResourcePath: () => "app://vault/video.mp4" } as unknown as DataAdapter;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => new Headers(init.headers).get("Range") === "bytes=0-2"
    ? new Response(data, { status: 206, headers: { "Content-Range": "bytes 0-2/3" } })
    : new Response(null, { status: 404 }));
  expect(await vaultMd5(adapter, "video.mp4", data.length)).toBe(createHash("md5").update(data).digest("hex"));
});

it("rejects a changed file and never reads an oversized video into memory", async () => {
  const readBinary = vi.fn(async () => new ArrayBuffer(2));
  const stat = vi.fn().mockResolvedValueOnce({ size: 1024 ** 3 }).mockResolvedValue({ size: 3 });
  const adapter = { getResourcePath: () => "app://vault/video.mp4", readBinary, stat } as unknown as DataAdapter;
  vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
  await expect(vaultMd5(adapter, "video.mp4", 3)).rejects.toThrow("Local file changed");
  expect(readBinary).not.toHaveBeenCalled();
  await expect(vaultMd5(adapter, "video.mp4", 3)).rejects.toThrow("Local file changed");
  await expect(vaultMd5(adapter, "video.mp4", 1024 ** 3)).rejects.toThrow("Cannot stream vault file");
  expect(readBinary).toHaveBeenCalledTimes(1);
});

it("never restarts an upload when the consumer fails", async () => {
  const readBinary = vi.fn();
  const adapter = { getResourcePath: () => "app://vault/video.mp4", readBinary } as unknown as DataAdapter;
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array([1])));
  const upload = vi.fn(async () => { throw new Error("Drive unavailable"); });
  await expect(withVaultReader(adapter, "video.mp4", 1, upload)).rejects.toThrow("Drive unavailable");
  expect(upload).toHaveBeenCalledTimes(1);
  expect(readBinary).not.toHaveBeenCalled();
});

function stage(failRename = false) {
  const files = new Map([["file", "old"]]);
  const adapter = {
    stat: async (path:string) => ({size: files.get(path)?.length}),
    exists: async (path:string) => files.has(path),
    mkdir: async () => undefined,
    writeBinary: async (path:string, data:ArrayBuffer) => files.set(path, new TextDecoder().decode(data)),
    appendBinary: async (path:string, data:ArrayBuffer) => files.set(path, files.get(path) + new TextDecoder().decode(data)),
    rename: async (path:string, to:string) => {
      if (failRename && to === "file" && !path.endsWith(".previous")) throw new Error("rename failed");
      files.set(to, files.get(path)!);
      files.delete(path);
    },
    remove: async (path:string) => files.delete(path),
  } as unknown as DataAdapter;
  return {files, adapter};
}

async function* chunks(fail = false) {
  yield new Uint8Array([65]);
  yield new Uint8Array([66]);
  if (fail) throw new Error("checksum failed");
}

it("replaces only after verification and rolls back failed transfers", async () => {
  for (const failure of ["download","verify","rename","none"]) {
    const {files, adapter} = stage(failure === "rename");
    const transfer = writeVaultChunks(adapter, "file", chunks(failure === "download"), async () => {
      expect(files.get("file")).toBe("old");
      if (failure === "verify") throw new Error("local edit");
    });
    if (failure === "none") await transfer;
    else await expect(transfer).rejects.toThrow();
    expect([...files]).toEqual([["file", failure === "none" ? "AB" : "old"]]);
  }
});
