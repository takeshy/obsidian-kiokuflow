import { createMd5 } from "../hash/index.ts";
import type { DriveFile, DriveTransport } from "./index.ts";

// Multiple of 256 KiB. Keep each response well below Desktop's IPC limit.
export const DRIVE_CHUNK_BYTES = 4 * 1024 * 1024;
export const LARGE_FILE_BYTES = 20 * 1024 * 1024;
type Source = { size: number; md5: string };
type Token = () => Promise<string>;

function validate(source: Source) {
  if (!Number.isSafeInteger(source.size) || source.size <= 0 || !/^[a-f0-9]{32}$/i.test(source.md5)) {
    throw new Error("Missing Drive transfer size or checksum");
  }
}

/** The consumer must stage the bytes until iteration completes successfully. */
export async function* downloadChunks(
  transport: DriveTransport, token: Token, id: string, source: Source,
): AsyncGenerator<Uint8Array> {
  validate(source);
  const hash = createMd5();
  for (let start = 0; start < source.size; start += DRIVE_CHUNK_BYTES) {
    const end = Math.min(source.size, start + DRIVE_CHUNK_BYTES) - 1;
    const response = await transport({
      url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`,
      method: "GET", headers: { Authorization: `Bearer ${await token()}`, Range: `bytes=${start}-${end}` },
    });
    if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${start}-${end}/${source.size}`) {
      throw new Error(`Unexpected Drive range (HTTP ${response.status})`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== end - start + 1) throw new Error("Incomplete Drive range");
    hash.update(bytes);
    yield bytes;
  }
  if (hash.digest() !== source.md5) throw new Error("Drive file changed during download");
}

export async function uploadChunks(
  transport: DriveTransport, token: Token,
  file: Source & { name: string; mimeType: string; parent: string; id?: string },
  read: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<DriveFile> {
  validate(file);
  const path = file.id ? `/${encodeURIComponent(file.id)}` : "";
  const init = await transport({
    url: `https://www.googleapis.com/upload/drive/v3/files${path}?uploadType=resumable&fields=id,name,mimeType,modifiedTime,createdTime,webViewLink,md5Checksum,size`,
    method: file.id ? "PATCH" : "POST",
    headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json",
      "X-Upload-Content-Type": file.mimeType, "X-Upload-Content-Length": String(file.size) },
    body: JSON.stringify(file.id ? {} : { name: file.name, parents: [file.parent] }),
  });
  const location = init.headers.get("location");
  if (init.status !== 200 || !location || new URL(location).origin !== "https://www.googleapis.com") {
    throw new Error(`Cannot start resumable Drive upload (HTTP ${init.status})`);
  }
  const hash = createMd5();
  for (let start = 0; start < file.size; start += DRIVE_CHUNK_BYTES) {
    const end = Math.min(file.size, start + DRIVE_CHUNK_BYTES) - 1;
    const body = await read(start, end - start + 1);
    if (body.length !== end - start + 1) throw new Error("Incomplete local read");
    hash.update(body);
    const last = end + 1 === file.size;
    // Drive only commits on the final PUT. Never commit a mix of two local revisions.
    if (last && hash.digest() !== file.md5) throw new Error(`Local file changed: ${file.name}`);
    const response = await transport({
      url: location, method: "PUT", body,
      headers: { Authorization: `Bearer ${await token()}`, "Content-Type": file.mimeType,
        "Content-Range": `bytes ${start}-${end}/${file.size}` },
    });
    if (last && (response.status === 200 || response.status === 201)) {
      const result = await response.json() as DriveFile;
      if (!result.id || (file.id && result.id !== file.id) || result.md5Checksum !== file.md5 || Number(result.size) !== file.size) {
        throw new Error("Cannot verify uploaded Drive file");
      }
      return result;
    }
    if (last || response.status !== 308 || response.headers.get("range") !== `bytes=0-${end}`) {
      throw new Error(`Incomplete Drive upload (HTTP ${response.status})`);
    }
  }
  throw new Error("Empty Drive upload");
}
