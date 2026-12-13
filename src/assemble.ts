/**
 * Stream page files into one chronological JSON document, or merge per-channel
 * JSONL files for a whole-server export.
 *
 * Pages are written by workers in whatever order they finish, so ordering is
 * reconstructed from the naming scheme: ``r<range>_<seq>.json``. Range numbers
 * ascend with time; within a range ``seq`` starts at the newest page and grows
 * toward older messages, and each page is newest-first.
 */
import { createReadStream } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { toSnowflake } from "./util.js";
import type { SlimMessage } from "./schema.js";

const PAGE_PATTERN = /^r(\d+)_(\d+)\.json$/;
const ID_PREFIX = /^\{"id":"(\d+)"/;
const WRITE_BUFFER_BYTES = 256 * 1024;
const MAX_OPEN_MERGE_STREAMS = 128;

class BufferedFileWriter {
  private chunks: string[] = [];
  private bufferedChars = 0;

  constructor(private readonly handle: FileHandle) {}

  async write(chunk: string): Promise<void> {
    this.chunks.push(chunk);
    this.bufferedChars += chunk.length;
    if (this.bufferedChars >= WRITE_BUFFER_BYTES) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (!this.chunks.length) return;
    const payload = this.chunks.join("");
    this.chunks = [];
    this.bufferedChars = 0;
    const buf = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await this.handle.write(
        buf,
        offset,
        buf.length - offset
      );
      if (bytesWritten === 0) {
        throw new AssemblyError("short write");
      }
      offset += bytesWritten;
    }
  }
}

export class AssemblyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssemblyError";
  }
}

export interface AssemblyResult {
  total: number;
  wrongAuthor: number;
  attachments: number;
  sizeBytes: number;
  oldestTimestamp: string | null;
  newestTimestamp: string | null;
  duplicateIds: number;
  ids: bigint[];
}

function emptyResult(): AssemblyResult {
  return {
    total: 0,
    wrongAuthor: 0,
    attachments: 0,
    sizeBytes: 0,
    oldestTimestamp: null,
    newestTimestamp: null,
    duplicateIds: 0,
    ids: [],
  };
}

async function rangeDir(
  pagesDir: string
): Promise<Map<number, Array<[number, string]>>> {
  const ranges = new Map<number, Array<[number, string]>>();
  let names: string[];
  try {
    names = await readdir(pagesDir);
  } catch {
    throw new AssemblyError(`no pages directory at ${pagesDir}`);
  }
  for (const name of names) {
    const match = PAGE_PATTERN.exec(name);
    if (!match) continue;
    const rangeIndex = Number(match[1]);
    const sequence = Number(match[2]);
    const rows = ranges.get(rangeIndex) ?? [];
    rows.push([sequence, name]);
    ranges.set(rangeIndex, rows);
  }
  return ranges;
}

async function* iterMessages(
  pagesDir: string,
  ranges: Map<number, Array<[number, string]>>
): AsyncGenerator<SlimMessage> {
  const indices = [...ranges.keys()].sort((a, b) => a - b);
  for (const rangeIndex of indices) {
    const rows = [...(ranges.get(rangeIndex) ?? [])].sort(
      (a, b) => b[0] - a[0]
    );
    for (const [, name] of rows) {
      const raw = await readFile(join(pagesDir, name), "utf8");
      const messages = JSON.parse(raw) as SlimMessage[];
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        yield messages[index];
      }
    }
  }
}

interface EmitState {
  previousId: bigint;
  keepIds: boolean;
}

function emit(
  message: SlimMessage,
  result: AssemblyResult,
  state: EmitState,
  authorId: string | null
): void {
  if (message.id === undefined) {
    throw new AssemblyError("message has no id");
  }
  const messageId = toSnowflake(message.id);
  if (messageId <= state.previousId) {
    throw new AssemblyError(
      `ordering violation: ${messageId} after ${state.previousId}`
    );
  }
  if (authorId !== null && message.author?.id !== authorId) {
    result.wrongAuthor += 1;
  }
  result.attachments += message.attachments?.length ?? 0;
  if (result.total === 0) result.oldestTimestamp = message.timestamp ?? null;
  result.newestTimestamp = message.timestamp ?? null;
  if (state.keepIds) {
    result.ids.push(messageId);
  }
  state.previousId = messageId;
  result.total += 1;
}

function metadataPrefix(metadata: Record<string, unknown>): string {
  const serialized = JSON.stringify({ export_metadata: metadata }, null, 2);
  return serialized.slice(0, -2) + ',\n  "messages": [\n';
}

async function ensureParent(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
}

export async function assemble(
  workdir: string,
  outPath: string,
  metadata: Record<string, unknown>,
  authorId: string | null,
  options: { keepIds?: boolean } = {}
): Promise<AssemblyResult> {
  const pagesDir = join(workdir, "pages");
  const ranges = await rangeDir(pagesDir);
  if (!ranges.size) throw new AssemblyError(`no page files in ${pagesDir}`);

  const result = emptyResult();
  const state: EmitState = {
    previousId: 0n,
    keepIds: Boolean(options.keepIds),
  };
  const tmpPath = `${outPath}.tmp`;
  await ensureParent(outPath);
  const handle = await open(tmpPath, "w");
  const writer = new BufferedFileWriter(handle);
  let first = true;
  try {
    await writer.write(metadataPrefix(metadata));
    for await (const message of iterMessages(pagesDir, ranges)) {
      emit(message, result, state, authorId);
      if (!first) await writer.write(",\n");
      await writer.write("    " + JSON.stringify(message));
      first = false;
    }
    await writer.write("\n  ]\n}\n");
    await writer.flush();
  } catch (err) {
    await handle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }
  await rename(tmpPath, outPath);
  result.sizeBytes = (await stat(outPath)).size;
  return result;
}

export async function assembleLines(
  workdir: string,
  outPath: string,
  authorId: string | null
): Promise<AssemblyResult> {
  const pagesDir = join(workdir, "pages");
  const ranges = await rangeDir(pagesDir);
  if (!ranges.size) throw new AssemblyError(`no page files in ${pagesDir}`);
  const result = emptyResult();
  const state: EmitState = { previousId: 0n, keepIds: false };
  const tmpPath = `${outPath}.tmp`;
  await ensureParent(outPath);
  const handle = await open(tmpPath, "w");
  const writer = new BufferedFileWriter(handle);
  try {
    for await (const message of iterMessages(pagesDir, ranges)) {
      emit(message, result, state, authorId);
      const serialized = JSON.stringify(message);
      const line =
        serialized.includes("\u2028") || serialized.includes("\u2029")
          ? serialized.replace(/[\u2028\u2029]/g, (ch) =>
              ch === "\u2028" ? "\\u2028" : "\\u2029"
            )
          : serialized;
      await writer.write(line + "\n");
    }
    await writer.flush();
  } catch (err) {
    await handle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }
  await rename(tmpPath, outPath);
  result.sizeBytes = (await stat(outPath)).size;
  return result;
}

function extractRawLineId(raw: string): bigint {
  const match = ID_PREFIX.exec(raw);
  if (match) return toSnowflake(match[1]);
  const parsed = JSON.parse(raw) as SlimMessage;
  return toSnowflake(parsed.id ?? "0");
}

async function* readRawLines(path: string): AsyncGenerator<string> {
  // Split strictly on 0x0a (\n) at the byte level (never node:readline, which
  // splits on U+2028/U+2029 inside JSON strings). 0x0a never appears inside
  // multi-byte UTF-8 sequences.
  const stream = createReadStream(path, { highWaterMark: 256 * 1024 });
  let pending: Buffer[] = [];
  const decodeLine = (buf: Buffer): string | null => {
    const end =
      buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.length - 1 : buf.length;
    const text = buf.subarray(0, end).toString("utf8").trim();
    return text || null;
  };
  try {
    for await (const rawChunk of stream) {
      const chunk = rawChunk as Buffer;
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) break;
        const slice = chunk.subarray(start, nl);
        const lineBuf = pending.length ? Buffer.concat([...pending, slice]) : slice;
        pending = [];
        const line = decodeLine(lineBuf);
        if (line) yield line;
        start = nl + 1;
      }
      if (start < chunk.length) {
        pending.push(Buffer.from(chunk.subarray(start)));
      }
    }
    if (pending.length) {
      const line = decodeLine(Buffer.concat(pending));
      if (line) yield line;
    }
  } finally {
    stream.destroy();
  }
}

interface HeapEntry {
  id: bigint;
  raw: string;
  iterator: AsyncGenerator<string>;
}

function less(a: HeapEntry, b: HeapEntry): boolean {
  return a.id < b.id;
}

function heapPush(heap: HeapEntry[], entry: HeapEntry): void {
  heap.push(entry);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (!less(heap[index], heap[parent])) break;
    [heap[index], heap[parent]] = [heap[parent], heap[index]];
    index = parent;
  }
}

function heapPop(heap: HeapEntry[]): HeapEntry | undefined {
  if (!heap.length) return undefined;
  const top = heap[0];
  const last = heap.pop();
  if (heap.length && last) {
    heap[0] = last;
    let index = 0;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;
      if (left < heap.length && less(heap[left], heap[smallest])) {
        smallest = left;
      }
      if (right < heap.length && less(heap[right], heap[smallest])) {
        smallest = right;
      }
      if (smallest === index) break;
      [heap[index], heap[smallest]] = [heap[smallest], heap[index]];
      index = smallest;
    }
  }
  return top;
}

async function mergeToJsonl(paths: string[], outPath: string): Promise<number> {
  const heap: HeapEntry[] = [];
  const iterators: Array<AsyncGenerator<string>> = [];
  await ensureParent(outPath);
  const handle = await open(outPath, "w");
  const writer = new BufferedFileWriter(handle);
  let previousId = 0n;
  let duplicateIds = 0;
  try {
    for (const path of paths) {
      const iterator = readRawLines(path);
      iterators.push(iterator);
      const first = await iterator.next();
      if (!first.done) {
        heapPush(heap, {
          id: extractRawLineId(first.value),
          raw: first.value,
          iterator,
        });
      }
    }
    while (heap.length) {
      const entry = heapPop(heap);
      if (!entry) break;
      if (entry.id !== previousId) {
        previousId = entry.id;
        await writer.write(entry.raw + "\n");
      } else {
        duplicateIds += 1;
      }
      const next = await entry.iterator.next();
      if (!next.done) {
        heapPush(heap, {
          id: extractRawLineId(next.value),
          raw: next.value,
          iterator: entry.iterator,
        });
      }
    }
    await writer.flush();
    return duplicateIds;
  } finally {
    await Promise.all(iterators.map((it) => it.return?.(undefined).catch(() => {})));
    await handle.close().catch(() => {});
  }
}

/**
 * Merge per-channel JSONL files into one chronological export. Snowflakes are
 * globally monotonic, so ordering by message id interleaves channels. Equal
 * ids are counted as duplicates and skipped.
 */
export async function mergeLines(
  paths: string[],
  outPath: string,
  metadata: Record<string, unknown>
): Promise<AssemblyResult> {
  const tempFiles: string[] = [];
  let inputs = paths;
  let intermediateDuplicates = 0;
  try {
    let pass = 0;
    while (inputs.length > MAX_OPEN_MERGE_STREAMS) {
      const nextInputs: string[] = [];
      for (let i = 0; i < inputs.length; i += MAX_OPEN_MERGE_STREAMS) {
        const batch = inputs.slice(i, i + MAX_OPEN_MERGE_STREAMS);
        if (batch.length === 1) {
          nextInputs.push(batch[0]);
          continue;
        }
        const mergedPath = `${outPath}.merge.${pass}.${nextInputs.length}.jsonl`;
        tempFiles.push(mergedPath);
        intermediateDuplicates += await mergeToJsonl(batch, mergedPath);
        nextInputs.push(mergedPath);
      }
      inputs = nextInputs;
      pass += 1;
    }

    const result = emptyResult();
    result.duplicateIds += intermediateDuplicates;
    const state: EmitState = { previousId: 0n, keepIds: false };
    const heap: HeapEntry[] = [];
    const iterators: Array<AsyncGenerator<string>> = [];

    const tmpPath = `${outPath}.tmp`;
    await ensureParent(outPath);
    const handle = await open(tmpPath, "w");
    const writer = new BufferedFileWriter(handle);
    let first = true;
    try {
      for (const path of inputs) {
        const iterator = readRawLines(path);
        iterators.push(iterator);
        const head = await iterator.next();
        if (!head.done) {
          heapPush(heap, {
            id: extractRawLineId(head.value),
            raw: head.value,
            iterator,
          });
        }
      }
      await writer.write(metadataPrefix(metadata));
      while (heap.length) {
        const entry = heapPop(heap);
        if (!entry) break;
        if (entry.id === state.previousId) {
          result.duplicateIds += 1;
        } else {
          const message = JSON.parse(entry.raw) as SlimMessage;
          emit(message, result, state, null);
          if (!first) await writer.write(",\n");
          await writer.write("    " + entry.raw);
          first = false;
        }
        const next = await entry.iterator.next();
        if (!next.done) {
          heapPush(heap, {
            id: extractRawLineId(next.value),
            raw: next.value,
            iterator: entry.iterator,
          });
        }
      }
      await writer.write("\n  ]\n}\n");
      await writer.flush();
    } catch (err) {
      await handle.close().catch(() => {});
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    } finally {
      await Promise.all(iterators.map((it) => it.return?.(undefined).catch(() => {})));
      await handle.close().catch(() => {});
    }
    await rename(tmpPath, outPath);
    result.sizeBytes = (await stat(outPath)).size;
    return result;
  } finally {
    await Promise.all(
      tempFiles.map((file) => rm(file, { force: true }).catch(() => {}))
    );
  }
}
