import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat as statPath,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  CHANNEL_FILE_WRITE_CHUNK_BYTES,
  CHANNEL_FILE_WRITE_MAX_BYTES,
} from "@clisbot/protocol/channel-files";
import type { AgentSessionConfig } from "../agent/agent-sdk-types.js";
import { sanitizeFileName } from "../file-upload/index.js";

/** Channel tools run as the agent's Host user. Do not impose a second,
 * Project-root filesystem policy on files the agent sends. The Hub must prove
 * that this is the session carrying the calling channel capability. */
export async function readChannelFileChunk(
  config: Pick<AgentSessionConfig, "mcpServers"> | undefined,
  request: {
    capabilityHash: string;
    path: string;
    offset: number;
    maxBytes: number;
    version?: string;
  },
): Promise<{ data: string; size: number; version: string }> {
  const server = config?.mcpServers?.channel_reply;
  const url = server && "url" in server ? new URL(server.url) : undefined;
  const token = url?.pathname.match(/^\/mcp\/channel\/([^/]+)$/)?.[1];
  if (!token || createHash("sha256").update(token).digest("hex") !== request.capabilityHash) {
    throw new Error("Channel file access does not belong to this agent session");
  }
  if (!path.isAbsolute(request.path)) throw new Error("File path must be absolute");
  // Nonblocking open prevents a FIFO/device path from hanging the Host.
  const file = await open(request.path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Not a regular file");
    if (stat.size > request.maxBytes) throw new Error("File exceeds the channel upload limit");
    const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (request.version !== undefined && request.version !== version) {
      throw new Error("File changed while sending; retry after it finishes writing");
    }
    if (request.offset > stat.size) throw new Error("Invalid file offset");
    const bytes = Buffer.alloc(Math.min(512 * 1024, stat.size - request.offset));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, request.offset);
    const after = await file.stat();
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    ) {
      throw new Error("File changed while sending; retry after it finishes writing");
    }
    return { data: bytes.subarray(0, bytesRead).toString("base64"), size: stat.size, version };
  } finally {
    await file.close();
  }
}

/** One chunk of an inbound channel attachment, as the Hub sends it. */
export interface ChannelFileWriteChunk {
  fileId: string;
  fileName: string;
  size: number;
  offset: number;
  data: string;
}

/**
 * Write one chunk of an inbound channel attachment the Hub downloaded. The Hub
 * and this Host need not share a filesystem, so the Agent is pointed at this
 * copy, never at the Hub's. A file lives at
 * `<clisbotHome>/uploads/channel/<fileId>/<name>`, beside the app's uploads;
 * `fileId` is fixed per file, so a retried prompt names the same path and a
 * finished file is not written twice. Chunks arrive in order from offset 0
 * into `<fileId>.part` beside the file's directory, renamed once complete; the
 * name may already use all 255 bytes a file name allows, so the partial file
 * is not named after it. Chunks of one file are written one at a time.
 */
export function writeChannelFileChunk(
  clisbotHome: string,
  chunk: ChannelFileWriteChunk,
): Promise<{ receivedBytes: number; path: string | null }> {
  return oneAtATime(chunk.fileId, () => writeChunk(clisbotHome, chunk));
}

/** The last task queued per `fileId`: two attempts at one file never interleave
 * their chunks, and cleanup never removes a file while it is being written. */
const fileTasks = new Map<string, Promise<void>>();

function oneAtATime<T>(fileId: string, task: () => Promise<T>): Promise<T> {
  const current = (fileTasks.get(fileId) ?? Promise.resolve()).then(task);
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  fileTasks.set(fileId, settled);
  void settled.finally(() => {
    if (fileTasks.get(fileId) === settled) fileTasks.delete(fileId);
  });
  return current;
}

async function writeChunk(
  clisbotHome: string,
  chunk: ChannelFileWriteChunk,
): Promise<{ receivedBytes: number; path: string | null }> {
  if (chunk.size > CHANNEL_FILE_WRITE_MAX_BYTES)
    throw new Error(`File exceeds the channel file limit of ${CHANNEL_FILE_WRITE_MAX_BYTES} bytes`);
  const bytes = Buffer.from(chunk.data, "base64");
  if (bytes.length > CHANNEL_FILE_WRITE_CHUNK_BYTES)
    throw new Error("Channel file chunk is too large");
  if (chunk.offset + bytes.length > chunk.size) throw new Error("Channel file chunk past its end");
  const channelUploads = path.join(clisbotHome, "uploads", "channel");
  const directory = path.join(channelUploads, chunk.fileId);
  const finalPath = path.join(directory, sanitizeFileName(chunk.fileName));
  const finished = await sizeOf(finalPath);
  if (finished === chunk.size) {
    // Sent again (a retry, or the message rendered again as context): still in
    // use, so its age for cleanup starts over.
    await touch(directory).catch(() => undefined);
    return { receivedBytes: chunk.size, path: finalPath };
  }
  const partPath = path.join(channelUploads, `${chunk.fileId}.part`);
  if (chunk.offset === 0) {
    await mkdir(directory, { recursive: true });
    // An attempt that left the directory behind may be old: cleanup must not
    // remove it while this one writes.
    await touch(directory);
  } else if ((await sizeOf(partPath)) !== chunk.offset)
    throw new Error("Channel file chunk out of order; send the file again from the start");
  await writeFile(partPath, bytes, { flag: chunk.offset === 0 ? "w" : "a" });
  const receivedBytes = chunk.offset + bytes.length;
  if (receivedBytes < chunk.size) return { receivedBytes, path: null };
  await rename(partPath, finalPath);
  return { receivedBytes, path: finalPath };
}

function touch(file: string): Promise<void> {
  const now = new Date();
  return utimes(file, now, now);
}

async function sizeOf(file: string): Promise<number | undefined> {
  const found = await statPath(file).catch(() => undefined);
  return found?.isFile() ? found.size : undefined;
}

/** How long a channel file is kept after it was last sent to the Host. */
export const CHANNEL_FILE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const CHANNEL_FILE_ENTRY = /^([a-f0-9]{64})(\.part)?$/;

/**
 * Remove channel files last sent more than `retentionMs` ago, and partial files
 * abandoned as long. Nothing else tracks them: the Hub only writes, and an
 * Agent reads a file while its turn runs. Only names this module writes are
 * touched. Returns how many entries were removed.
 */
export async function pruneChannelFiles(
  clisbotHome: string,
  options: { now?: number; retentionMs?: number } = {},
): Promise<number> {
  const root = path.join(clisbotHome, "uploads", "channel");
  const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const cutoff = (options.now ?? Date.now()) - (options.retentionMs ?? CHANNEL_FILE_RETENTION_MS);
  let removed = 0;
  for (const name of names) {
    const fileId = CHANNEL_FILE_ENTRY.exec(name)?.[1];
    if (fileId === undefined) continue;
    const entry = path.join(root, name);
    const expired = await oneAtATime(fileId, async () => {
      const found = await lstat(entry).catch(() => undefined);
      if (found === undefined || found.mtimeMs > cutoff) return false;
      await rm(entry, { recursive: true, force: true });
      return true;
    });
    if (expired) removed += 1;
  }
  return removed;
}

/** Prune channel files now and every `intervalMs` (an hour); the returned stop
 * waits for a run in progress. */
export function startChannelFileCleanup(input: {
  clisbotHome: string;
  onError: (error: unknown) => void;
  intervalMs?: number;
}): () => Promise<void> {
  let stopped = false;
  let pending: Promise<void> | undefined;
  const run = () => {
    if (stopped || pending) return;
    pending = pruneChannelFiles(input.clisbotHome)
      .then(() => undefined, input.onError)
      .finally(() => {
        pending = undefined;
      });
  };
  const timer = setInterval(run, input.intervalMs ?? 60 * 60 * 1000);
  timer.unref();
  run();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}
