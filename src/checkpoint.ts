/**
 * Checkpoint manifest and per-range progress persistence for resumable crawls.
 *
 * Layout inside a channel workdir:
 * - ``crawl.json``                Versioned manifest (v2; reads v1 seamlessly)
 * - ``checkpoints/rXXXX.json``    Per-range cursor + page count for in-flight ranges
 * - ``done/XXXX.done``            Completion marker for finished ranges
 * - ``pages/rXXXX_YYYY.json``     Newest-first message batches per range
 */
import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DiscordError } from "./api.js";
import { AssemblyError } from "./assemble.js";

export const CHECKPOINT_VERSION = 2 as const;
export const SUPPORTED_CHECKPOINT_VERSIONS = [1, 2] as const;

export type CrawlStatus =
  | "in_progress"
  | "interrupted"
  | "token_expired"
  | "completed"
  | "failed";

const VALID_CRAWL_STATUSES = new Set<CrawlStatus>([
  "in_progress",
  "interrupted",
  "token_expired",
  "completed",
  "failed",
]);

export type CheckpointErrorCode =
  | "CORRUPT_JSON"
  | "UNSUPPORTED_VERSION"
  | "INVALID_MANIFEST"
  | "CONFIG_MISMATCH"
  | "CORRUPT_RANGE_CHECKPOINT";

/**
 * Raised when a checkpoint manifest is corrupted, incompatible, or has an
 * unsupported schema version. Extends ``AssemblyError`` so existing error
 * handlers continue to catch it transparently.
 */
export class CheckpointError extends AssemblyError {
  readonly code: CheckpointErrorCode;
  readonly filePath?: string;

  constructor(
    code: CheckpointErrorCode,
    message: string,
    filePath?: string
  ) {
    super(message);
    this.name = "CheckpointError";
    this.code = code;
    this.filePath = filePath;
  }
}

export interface CrawlManifest {
  version: typeof CHECKPOINT_VERSION;
  channelId: string;
  authorId: string | null;
  loId: string;
  hiId: string;
  ranges: number;
  mode: string;
  lineOutput: boolean;
  includeAttachments: boolean;
  status: CrawlStatus;
  interruptedReason?: string | null;
  interruptedHttpStatus?: number | null;
  rangesCompleted?: number;
  createdAt?: string;
  updatedAt: string;
}

export interface ManifestConfigInput {
  channelId: string;
  authorId: string | null;
  loId: bigint;
  hiId: bigint;
  ranges: number;
  mode: string;
  lineOutput: boolean;
  includeAttachments: boolean;
}

export interface RangeCheckpoint {
  version: typeof CHECKPOINT_VERSION;
  index: number;
  lo: string;
  hi: string;
  nextBefore: string;
  pagesFetched: number;
  pagesWritten: number;
  scanned: number;
  matched: number;
  updatedAt: string;
}

export interface TokenDeathInfo {
  status: number;
  code?: number | null;
  message: string;
  resumable: boolean;
  checkpointPath: string;
}

const pad = (value: number): string => String(value).padStart(4, "0");

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNonNegativeSnowflake(value: unknown, fieldName: string): bigint {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`field "${fieldName}" must be a numeric snowflake string`);
  }
  return BigInt(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export async function atomicWriteJson(
  path: string,
  data: unknown,
  pretty = false
): Promise<void> {
  const tmpPath = `${path}.tmp`;
  const payload = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  await writeFile(tmpPath, payload, "utf8");
  await rename(tmpPath, path);
}

export function rangeCheckpointPath(
  checkpointsDir: string,
  index: number
): string {
  return join(checkpointsDir, `r${pad(index)}.json`);
}

export async function writeRangeCheckpoint(
  checkpointsDir: string,
  checkpoint: RangeCheckpoint
): Promise<void> {
  await atomicWriteJson(
    rangeCheckpointPath(checkpointsDir, checkpoint.index),
    checkpoint,
    false
  );
}

export async function removeRangeCheckpoint(
  checkpointsDir: string,
  index: number
): Promise<void> {
  await rm(rangeCheckpointPath(checkpointsDir, index), { force: true });
}

export function parseAndValidateManifest(
  raw: string,
  filePath: string
): { manifest: CrawlManifest; sourceVersion: 1 | 2 } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new CheckpointError(
      "CORRUPT_JSON",
      `Checkpoint manifest ${filePath} is unreadable (invalid JSON: ${reason}); ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  if (!isPlainObject(parsed)) {
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} must be a JSON object; ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  const version = parsed.version;
  if (version !== 1 && version !== 2) {
    throw new CheckpointError(
      "UNSUPPORTED_VERSION",
      `Checkpoint manifest ${filePath} has unsupported version ${JSON.stringify(version)} ` +
        `(supported versions: ${SUPPORTED_CHECKPOINT_VERSIONS.join(", ")}); ` +
        "upgrade the exporter or delete the work directory to start over",
      filePath
    );
  }

  if (typeof parsed.channelId !== "string" || parsed.channelId.length === 0) {
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} is missing a valid "channelId"; ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  if (
    parsed.authorId !== undefined &&
    parsed.authorId !== null &&
    typeof parsed.authorId !== "string"
  ) {
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} has an invalid "authorId"; ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  let loBig: bigint;
  let hiBig: bigint;
  try {
    loBig = parseNonNegativeSnowflake(parsed.loId, "loId");
    hiBig = parseNonNegativeSnowflake(parsed.hiId, "hiId");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} has an invalid range boundary (${reason}); ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }
  if (loBig > hiBig) {
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} has an invalid range boundary (loId ${loBig} > hiId ${hiBig}); ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  if (
    typeof parsed.ranges !== "number" ||
    !Number.isInteger(parsed.ranges) ||
    parsed.ranges <= 0
  ) {
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} has an invalid "ranges" count; ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  if (typeof parsed.mode !== "string" || parsed.mode.length === 0) {
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} has an invalid "mode"; ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  if (typeof parsed.lineOutput !== "boolean") {
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} has an invalid "lineOutput" flag; ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  if (
    parsed.includeAttachments !== undefined &&
    typeof parsed.includeAttachments !== "boolean"
  ) {
    throw new CheckpointError(
      "INVALID_MANIFEST",
      `Checkpoint manifest ${filePath} has an invalid "includeAttachments" flag; ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }

  let status: CrawlStatus = "in_progress";
  if (parsed.status !== undefined) {
    if (
      typeof parsed.status !== "string" ||
      !VALID_CRAWL_STATUSES.has(parsed.status as CrawlStatus)
    ) {
      throw new CheckpointError(
        "INVALID_MANIFEST",
        `Checkpoint manifest ${filePath} has an invalid "status" (${JSON.stringify(parsed.status)}); ` +
          "use a different work directory or delete it to start over",
        filePath
      );
    }
    status = parsed.status as CrawlStatus;
  }

  const now = new Date().toISOString();
  const manifest: CrawlManifest = {
    version: CHECKPOINT_VERSION,
    channelId: parsed.channelId,
    authorId: (parsed.authorId as string | null | undefined) ?? null,
    loId: String(loBig),
    hiId: String(hiBig),
    ranges: parsed.ranges,
    mode: parsed.mode,
    lineOutput: parsed.lineOutput,
    includeAttachments:
      parsed.includeAttachments !== undefined
        ? parsed.includeAttachments
        : true,
    status,
    interruptedReason:
      typeof parsed.interruptedReason === "string"
        ? parsed.interruptedReason
        : null,
    interruptedHttpStatus:
      typeof parsed.interruptedHttpStatus === "number"
        ? parsed.interruptedHttpStatus
        : null,
    rangesCompleted: isNonNegativeInteger(parsed.rangesCompleted)
      ? parsed.rangesCompleted
      : 0,
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : now,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : now,
  };

  return { manifest, sourceVersion: version };
}

export function assertManifestCompatible(
  manifest: CrawlManifest,
  expected: ManifestConfigInput,
  workdir: string,
  filePath?: string
): void {
  const diffs: string[] = [];
  if (manifest.channelId !== expected.channelId) diffs.push("channelId");
  if ((manifest.authorId ?? null) !== expected.authorId) diffs.push("authorId");
  if (manifest.loId !== String(expected.loId)) diffs.push("loId");
  if (manifest.ranges !== expected.ranges) diffs.push("ranges");
  if (manifest.mode !== expected.mode) diffs.push("mode");
  if (manifest.lineOutput !== expected.lineOutput) diffs.push("lineOutput");
  if ((manifest.includeAttachments ?? true) !== expected.includeAttachments) {
    diffs.push("includeAttachments");
  }

  if (diffs.length > 0) {
    throw new CheckpointError(
      "CONFIG_MISMATCH",
      `work directory ${workdir} belongs to a different export ` +
        `(changed: ${diffs.join(", ")}); ` +
        "use a different work directory or delete it to start over",
      filePath
    );
  }
}

export async function loadOrCreateManifest(
  workdir: string,
  expected: ManifestConfigInput
): Promise<{
  manifest: CrawlManifest;
  resumed: boolean;
  manifestPath: string;
}> {
  await mkdir(workdir, { recursive: true });
  const manifestPath = join(workdir, "crawl.json");
  const now = new Date().toISOString();

  if (await pathExists(manifestPath)) {
    let raw: string;
    try {
      raw = await readFile(manifestPath, "utf8");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new CheckpointError(
        "CORRUPT_JSON",
        `Checkpoint manifest ${manifestPath} could not be read (${reason}); ` +
          "use a different work directory or delete it to start over",
        manifestPath
      );
    }

    const { manifest: previous } = parseAndValidateManifest(raw, manifestPath);
    assertManifestCompatible(previous, expected, workdir, manifestPath);

    const updated: CrawlManifest = {
      ...previous,
      version: CHECKPOINT_VERSION,
      status: "in_progress",
      interruptedReason: null,
      interruptedHttpStatus: null,
      updatedAt: now,
    };
    await atomicWriteJson(manifestPath, updated, true);
    return { manifest: updated, resumed: true, manifestPath };
  }

  const fresh: CrawlManifest = {
    version: CHECKPOINT_VERSION,
    channelId: expected.channelId,
    authorId: expected.authorId,
    loId: String(expected.loId),
    hiId: String(expected.hiId),
    ranges: expected.ranges,
    mode: expected.mode,
    lineOutput: expected.lineOutput,
    includeAttachments: expected.includeAttachments,
    status: "in_progress",
    interruptedReason: null,
    interruptedHttpStatus: null,
    rangesCompleted: 0,
    createdAt: now,
    updatedAt: now,
  };
  await atomicWriteJson(manifestPath, fresh, true);
  return { manifest: fresh, resumed: false, manifestPath };
}

export async function updateManifestStatus(
  manifestPath: string,
  manifest: CrawlManifest,
  update: {
    status: CrawlStatus;
    rangesCompleted: number;
    interruptedReason?: string | null;
    interruptedHttpStatus?: number | null;
  }
): Promise<CrawlManifest> {
  const updated: CrawlManifest = {
    ...manifest,
    version: CHECKPOINT_VERSION,
    status: update.status,
    rangesCompleted: update.rangesCompleted,
    interruptedReason: update.interruptedReason ?? null,
    interruptedHttpStatus: update.interruptedHttpStatus ?? null,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJson(manifestPath, updated, true);
  return updated;
}

export function parseAndValidateRangeCheckpoint(
  raw: string,
  filePath: string,
  expectedIndex: number,
  expectedLo: bigint,
  expectedHi: bigint
): RangeCheckpoint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new CheckpointError(
      "CORRUPT_RANGE_CHECKPOINT",
      `Range checkpoint ${filePath} is not valid JSON (${reason})`,
      filePath
    );
  }

  if (!isPlainObject(parsed)) {
    throw new CheckpointError(
      "CORRUPT_RANGE_CHECKPOINT",
      `Range checkpoint ${filePath} must be a JSON object`,
      filePath
    );
  }

  if (parsed.version !== CHECKPOINT_VERSION) {
    throw new CheckpointError(
      "CORRUPT_RANGE_CHECKPOINT",
      `Range checkpoint ${filePath} has unsupported version ${JSON.stringify(parsed.version)}`,
      filePath
    );
  }

  if (parsed.index !== expectedIndex) {
    throw new CheckpointError(
      "CORRUPT_RANGE_CHECKPOINT",
      `Range checkpoint ${filePath} index ${JSON.stringify(parsed.index)} does not match expected ${expectedIndex}`,
      filePath
    );
  }

  let loBig: bigint;
  let hiBig: bigint;
  let nextBeforeBig: bigint;
  try {
    loBig = parseNonNegativeSnowflake(parsed.lo, "lo");
    hiBig = parseNonNegativeSnowflake(parsed.hi, "hi");
    nextBeforeBig = parseNonNegativeSnowflake(parsed.nextBefore, "nextBefore");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new CheckpointError(
      "CORRUPT_RANGE_CHECKPOINT",
      `Range checkpoint ${filePath} has invalid snowflake fields (${reason})`,
      filePath
    );
  }

  if (loBig !== expectedLo || hiBig !== expectedHi) {
    throw new CheckpointError(
      "CORRUPT_RANGE_CHECKPOINT",
      `Range checkpoint ${filePath} bounds (${loBig}-${hiBig}) do not match expected (${expectedLo}-${expectedHi})`,
      filePath
    );
  }

  if (nextBeforeBig < expectedLo || nextBeforeBig > expectedHi) {
    throw new CheckpointError(
      "CORRUPT_RANGE_CHECKPOINT",
      `Range checkpoint ${filePath} cursor nextBefore=${nextBeforeBig} is outside [${expectedLo}, ${expectedHi}]`,
      filePath
    );
  }

  if (
    !isNonNegativeInteger(parsed.pagesFetched) ||
    !isNonNegativeInteger(parsed.pagesWritten) ||
    !isNonNegativeInteger(parsed.scanned) ||
    !isNonNegativeInteger(parsed.matched)
  ) {
    throw new CheckpointError(
      "CORRUPT_RANGE_CHECKPOINT",
      `Range checkpoint ${filePath} has invalid counter fields`,
      filePath
    );
  }

  return {
    version: CHECKPOINT_VERSION,
    index: expectedIndex,
    lo: String(loBig),
    hi: String(hiBig),
    nextBefore: String(nextBeforeBig),
    pagesFetched: parsed.pagesFetched,
    pagesWritten: parsed.pagesWritten,
    scanned: parsed.scanned,
    matched: parsed.matched,
    updatedAt:
      typeof parsed.updatedAt === "string"
        ? parsed.updatedAt
        : new Date().toISOString(),
  };
}

export async function loadRangeCheckpoints(
  checkpointsDir: string,
  pagesDir: string,
  ranges: Array<[bigint, bigint]>,
  completedRanges: ReadonlySet<number>
): Promise<{
  checkpoints: Map<number, RangeCheckpoint>;
  warnings: string[];
}> {
  const checkpoints = new Map<number, RangeCheckpoint>();
  const warnings: string[] = [];

  let entries: string[];
  try {
    entries = await readdir(checkpointsDir);
  } catch {
    return { checkpoints, warnings };
  }

  const tmpFiles: string[] = [];
  const candidateFiles: Array<{ index: number; path: string }> = [];

  for (const name of entries) {
    if (name.endsWith(".tmp")) {
      tmpFiles.push(name);
      continue;
    }
    const match = /^r(\d+)\.json$/.exec(name);
    if (!match) continue;
    const index = Number(match[1]);
    const filePath = join(checkpointsDir, name);
    if (index < 0 || index >= ranges.length || completedRanges.has(index)) {
      await rm(filePath, { force: true });
      continue;
    }
    candidateFiles.push({ index, path: filePath });
  }

  if (tmpFiles.length > 0) {
    await Promise.all(
      tmpFiles.map((name) => rm(join(checkpointsDir, name), { force: true }))
    );
  }

  await Promise.all(
    candidateFiles.map(async ({ index, path }) => {
      const [lo, hi] = ranges[index];
      try {
        const raw = await readFile(path, "utf8");
        const cp = parseAndValidateRangeCheckpoint(raw, path, index, lo, hi);
        // Verify all expected page files 1..pagesWritten exist on disk.
        for (let seq = 1; seq <= cp.pagesWritten; seq += 1) {
          const pagePath = join(pagesDir, `r${pad(index)}_${pad(seq)}.json`);
          if (!(await pathExists(pagePath))) {
            throw new CheckpointError(
              "CORRUPT_RANGE_CHECKPOINT",
              `Range checkpoint ${path} references missing page file ${pagePath}`,
              path
            );
          }
        }
        checkpoints.set(index, cp);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Recovered corrupt checkpoint for range ${index}: ${reason}; re-crawling range from scratch`
        );
        await rm(path, { force: true });
      }
    })
  );

  return { checkpoints, warnings };
}

export function isDiscordJsonErrorBody(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    return (
      isPlainObject(parsed) && ("code" in parsed || "message" in parsed)
    );
  } catch {
    return false;
  }
}

export function isTokenDeathError(err: unknown): err is DiscordError {
  if (!(err instanceof DiscordError)) return false;
  if (err.status === 401) return true;
  if (err.status === 403 && isDiscordJsonErrorBody(err.body)) return true;
  return false;
}

export function buildTokenDeathInfo(
  err: DiscordError,
  checkpointPath: string
): TokenDeathInfo {
  let discordCode: number | null = null;
  let discordMessage: string | null = null;
  try {
    const parsed: unknown = JSON.parse(err.body);
    if (isPlainObject(parsed)) {
      if (typeof parsed.code === "number") discordCode = parsed.code;
      if (typeof parsed.message === "string") discordMessage = parsed.message;
    }
  } catch {
    // Ignore non-JSON body (e.g., 401 plain text).
  }

  const detail = discordMessage
    ? `${discordMessage}${discordCode !== null ? ` (code ${discordCode})` : ""}`
    : err.message;

  const message =
    err.status === 401
      ? `Discord token rejected or expired (HTTP 401: ${detail}). Progress saved to ${checkpointPath}; resume with a new token (a bot token is recommended).`
      : `Discord denied access (HTTP 403: ${detail}). Progress saved to ${checkpointPath}; verify channel permissions or replace the token and resume.`;

  return {
    status: err.status,
    code: discordCode,
    message,
    resumable: true,
    checkpointPath,
  };
}
