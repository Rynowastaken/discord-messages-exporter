/**
 * Streaming reader for the exporter's JSON format.
 *
 * The console indexes exports and the attachment archiver scans the same file,
 * so the token-level parser lives in the core package rather than the web UI.
 */
import { createReadStream } from "node:fs";

export interface ScanCallbacks {
  onMetadata: (metadata: Record<string, unknown>) => void;
  onMessage: (message: Record<string, unknown>, index: number) => void;
  filterRaw?: (raw: string) => boolean;
  onProgress?: (bytes: number, indexed: number) => void;
  signal?: AbortSignal;
}

export async function scanExportFile(
  sourcePath: string,
  callbacks: ScanCallbacks
): Promise<void> {
  const stream = createReadStream(sourcePath, {
    highWaterMark: 1024 * 1024,
  });
  let bytes = 0;
  let messages = 0;
  let depth = 0;
  let rootStarted = false;
  let inString = false;
  let escaped = false;
  let expectingKey = false;
  let keyCapture: Buffer[] | null = null;
  let currentKey: string | null = null;
  let inMessages = false;
  let sawMessages = false;
  let captureParts: Buffer[] | null = null;
  let captureBase = 0;
  let captureKind: "metadata" | "message" | null = null;

  const QUOTE = 0x22;     // "
  const BACKSLASH = 0x5c; // \
  const LBRACE = 0x7b;    // {
  const RBRACE = 0x7d;    // }
  const LBRACKET = 0x5b;  // [
  const RBRACKET = 0x5d;  // ]
  const COMMA = 0x2c;     // ,

  try {
    for await (const rawChunk of stream) {
      if (callbacks.signal?.aborted) throw new Error("indexing cancelled");
      const chunk = rawChunk as Buffer;
      bytes += chunk.length;
      let sliceStart = captureParts !== null ? 0 : -1;
      let keySliceStart = keyCapture !== null ? 0 : -1;

      for (let i = 0; i < chunk.length; i += 1) {
        if (inString) {
          if (escaped) {
            escaped = false;
            continue;
          }
          const quoteIdx = chunk.indexOf(QUOTE, i);
          if (quoteIdx === -1) {
            let backslashes = 0;
            for (let k = chunk.length - 1; k >= i && chunk[k] === BACKSLASH; k -= 1) {
              backslashes += 1;
            }
            escaped = (backslashes & 1) === 1;
            break;
          }
          let backslashes = 0;
          for (let k = quoteIdx - 1; k >= i && chunk[k] === BACKSLASH; k -= 1) {
            backslashes += 1;
          }
          if ((backslashes & 1) === 1) {
            i = quoteIdx;
            continue;
          }
          inString = false;
          if (captureParts === null && keyCapture !== null) {
            keyCapture.push(chunk.subarray(keySliceStart, quoteIdx + 1));
            const rawKey =
              keyCapture.length === 1
                ? keyCapture[0].toString("utf8")
                : Buffer.concat(keyCapture).toString("utf8");
            currentKey = JSON.parse(rawKey) as string;
            keyCapture = null;
            keySliceStart = -1;
            expectingKey = false;
          }
          i = quoteIdx;
          continue;
        }

        const code = chunk[i];
        if (captureParts !== null) {
          if (code === QUOTE) {
            inString = true;
            continue;
          }
          if (code === LBRACE || code === LBRACKET) {
            depth += 1;
            continue;
          }
          if (code === RBRACE || code === RBRACKET) {
            depth -= 1;
            if (depth === captureBase) {
              captureParts.push(chunk.subarray(sliceStart, i + 1));
              const value =
                captureParts.length === 1
                  ? captureParts[0].toString("utf8")
                  : Buffer.concat(captureParts).toString("utf8");
              const kind = captureKind;
              captureParts = null;
              captureKind = null;
              sliceStart = -1;
              if (kind === "metadata") {
                callbacks.onMetadata(JSON.parse(value) as Record<string, unknown>);
              } else if (kind === "message") {
                if (!callbacks.filterRaw || callbacks.filterRaw(value)) {
                  callbacks.onMessage(
                    JSON.parse(value) as Record<string, unknown>,
                    messages
                  );
                }
                messages += 1;
              }
            }
          }
          continue;
        }

        if (code === QUOTE) {
          inString = true;
          if (depth === 1 && expectingKey) {
            keyCapture = [];
            keySliceStart = i;
          }
          continue;
        }
        if (code === LBRACE || code === LBRACKET) {
          if (!rootStarted && depth === 0 && code === LBRACE) {
            rootStarted = true;
            depth = 1;
            expectingKey = true;
            continue;
          }
          if (depth === 1 && currentKey === "export_metadata" && code === LBRACE) {
            captureParts = [];
            sliceStart = i;
            captureBase = 1;
            captureKind = "metadata";
            depth = 2;
            continue;
          }
          if (inMessages && depth === 2 && code === LBRACE) {
            captureParts = [];
            sliceStart = i;
            captureBase = 2;
            captureKind = "message";
            depth = 3;
            continue;
          }
          if (depth === 1 && currentKey === "messages" && code === LBRACKET) {
            inMessages = true;
            sawMessages = true;
            depth = 2;
            continue;
          }
          depth += 1;
          continue;
        }
        if (code === RBRACE || code === RBRACKET) {
          depth -= 1;
          if (inMessages && depth === 1 && code === RBRACKET) {
            inMessages = false;
            currentKey = null;
          }
          continue;
        }
        if (code === COMMA && depth === 1) {
          expectingKey = true;
          currentKey = null;
        }
      }

      if (captureParts !== null && sliceStart >= 0 && sliceStart < chunk.length) {
        captureParts.push(chunk.subarray(sliceStart));
      }
      if (keyCapture !== null && keySliceStart >= 0 && keySliceStart < chunk.length) {
        keyCapture.push(chunk.subarray(keySliceStart));
      }
      callbacks.onProgress?.(bytes, messages);
    }
  } finally {
    stream.destroy();
  }
  if (!rootStarted) {
    throw new Error("the file is not a JSON object");
  }
  if (!sawMessages) {
    throw new Error("the file has no messages array");
  }
  if (depth !== 0) {
    throw new Error("the export file is not complete JSON");
  }
  if (captureParts !== null || inString) {
    throw new Error("the export file ends inside a JSON value");
  }
}
