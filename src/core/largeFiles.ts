import { Platform, type DataAdapter } from "obsidian";
import { createMd5 } from "../../vendor/kiokuflow-sync-core/src/hash";
import { DRIVE_CHUNK_BYTES } from "../../vendor/kiokuflow-sync-core/src/drive/transfer";
import { WORKSPACE_FOLDER } from "../types";

type ReadChunk = (offset: number, length: number) => Promise<Uint8Array>;

// readBinary transfers the entire file across the native bridge. Keep this
// fallback bounded even when a WebView cannot serve its local resource URL.
const MAX_BUFFERED_READ_BYTES = 32 * 1024 * 1024;

async function openVaultStream(adapter: DataAdapter, path: string, size: number) {
  let reason = "";
  // Some mobile resource handlers only serve media on range requests.
  for (const ranged of [false, true]) {
    try {
      const response = await fetch(adapter.getResourcePath(path), {
        cache: "no-store",
        headers: ranged ? { Range: `bytes=0-${size - 1}` } : undefined,
      });
      if (response.ok && response.body) return response.body.getReader();
      reason = response.ok ? "no response stream" : `HTTP ${response.status}`;
      await response.body?.cancel();
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  if (size > MAX_BUFFERED_READ_BYTES) {
    throw new Error(`Cannot stream vault file: ${path} (${reason}, exceeds 32 MiB fallback limit)`);
  }
  return null;
}

/** Only load Node on desktop. Mobile adapters expose a local resource URL. */
export async function withVaultReader<T>(
  adapter: DataAdapter, path: string, size: number, work: (read: ReadChunk) => Promise<T>,
): Promise<T> {
  if (Platform.isDesktopApp && "getFullPath" in adapter && typeof adapter.getFullPath === "function") {
    const fs = await import("node:fs/promises");
    const file = await fs.open(adapter.getFullPath(path) as string, "r");
    try {
      return await work(async (offset, length) => {
        const bytes = new Uint8Array(length);
        let pos = 0;
        while (pos < length) {
          const { bytesRead } = await file.read(bytes, pos, length - pos, offset + pos);
          if (!bytesRead) throw new Error(`Short local read: ${path}`);
          pos += bytesRead;
        }
        return bytes;
      });
    } finally {
      await file.close();
    }
  }

  // requestUrl materializes the whole response. Use the WebView's stream for
  // the local resource and keep at most one unfinished read between chunks.
  const reader = await openVaultStream(adapter, path, size);
  if (!reader) {
    // The file may have been replaced while the stream requests were pending.
    if ((await adapter.stat(path))?.size !== size) throw new Error(`Local file changed: ${path}`);
    const data = await adapter.readBinary(path);
    if (data.byteLength !== size) throw new Error(`Local file changed: ${path}`);
    return work((offset, length) => Promise.resolve(new Uint8Array(data, offset, length)));
  }
  let pending: Uint8Array = new Uint8Array();
  let position = 0;
  try {
    return await work(async (offset, length) => {
      if (position !== offset) throw new Error("Non-sequential local read");
      const bytes = new Uint8Array(length);
      let pos = 0;
      while (pos < length) {
        if (!pending.length) {
          const next = await reader.read();
          if (next.done) throw new Error(`Short local read: ${path}`);
          pending = next.value;
        }
        const count = Math.min(length - pos, pending.length);
        bytes.set(pending.subarray(0, count), pos);
        pending = pending.subarray(count);
        pos += count;
      }
      position += length;
      return bytes;
    });
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function vaultMd5(adapter: DataAdapter, path: string, size: number) {
  return withVaultReader(adapter, path, size, async read => {
    const hash = createMd5();
    for (let i = 0; i < size; i += DRIVE_CHUNK_BYTES) {
      hash.update(await read(i, Math.min(size - i, DRIVE_CHUNK_BYTES)));
    }
    return hash.digest();
  });
}

/** Stage in the sync-excluded workspace. Never publish a partial download. */
export async function writeVaultChunks(
  adapter: DataAdapter, path: string, chunks: AsyncIterable<Uint8Array>, verify: () => Promise<void>,
) {
  if (typeof adapter.appendBinary !== "function") {
    throw new Error(`Update Obsidian to 1.12.3 or later to download large files: ${path}`);
  }
  if (!await adapter.exists(WORKSPACE_FOLDER)) {
    try { await adapter.mkdir(WORKSPACE_FOLDER); } catch (error) {
      if (!await adapter.exists(WORKSPACE_FOLDER)) throw error;
    }
  }
  const staged = `${WORKSPACE_FOLDER}/.transfer-${crypto.randomUUID()}`;
  const previous = `${staged}.previous`;
  try {
    let written = 0;
    for await (const chunk of chunks) {
      if (!chunk.length) continue;
      const data = chunk.byteLength === chunk.buffer.byteLength && chunk.buffer instanceof ArrayBuffer
        ? chunk.buffer : chunk.slice().buffer;
      if (written === 0) await adapter.writeBinary(staged, data);
      else await adapter.appendBinary(staged, data);
      written += chunk.length;
    }
    if (!written || (await adapter.stat(staged))?.size !== written) throw new Error(`Incomplete staged file: ${path}`);
    await verify();
    const exists = await adapter.exists(path);
    if (exists) await adapter.rename(path, previous);
    try {
      await adapter.rename(staged, path);
    } catch (error) {
      if (exists) await adapter.rename(previous, path);
      throw error;
    }
    if (exists) await adapter.remove(previous);
  } finally {
    if (await adapter.exists(staged)) await adapter.remove(staged);
  }
}
