import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { DataAdapter } from "obsidian";
import { Platform } from "./stubs/obsidian";
import { vaultMd5, writeVaultChunks } from "../src/core/largeFiles";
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

function stage(failRename = false) {
  const files = new Map([["file", "old"]]);
  const adapter = {
    stat: async (path:string) => ({size: files.get(path)?.length}),
    exists: async (path:string) => files.has(path),
    mkdir: async () => undefined,
    writeBinary: async (path:string) => files.set(path, ""),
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
