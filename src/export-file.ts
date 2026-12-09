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
  onProgress?: (bytes: number, indexed: number) => void;
  signal?: AbortSignal;
}

export async function scanExportFile(
  sourcePath: string,
  callbacks: ScanCallbacks
): Promise<void> {
  const stream = createReadStream(sourcePath, {
    encoding: "utf8",
    highWaterMark: 1024 * 1024,
  });
  let bytes = 0;
  let messages = 0;
  let depth = 0;
  let rootStarted = false;
  let inString = false;
  let escaped = false;
  let expectingKey = false;
  let keyCapture: string | null = null;
  let currentKey: string | null = null;
  let inMessages = false;
  let sawMessages = false;
  let captureParts: string[] | null = null;
  let captureBase = 0;
  let captureKind: "metadata" | "message" | null = null;

  const QUOTE = 34;      // "
  const BACKSLASH = 92;  // \
  const LBRACE = 123;    // {
  const RBRACE = 125;    // }
  const LBRACKET = 91;   // [
  const RBRACKET = 93;   // ]
  const COMMA = 44;      // ,

  try {
    for await (const chunk of stream as AsyncIterable<string>) {
      if (callbacks.signal?.aborted) throw new Error("indexing cancelled");
      bytes += Buffer.byteLength(chunk);
      let sliceStart = captureParts !== null ? 0 : -1;

      for (let i = 0; i < chunk.length; i += 1) {
        const code = chunk.charCodeAt(i);
        if (captureParts !== null) {
          if (inString) {
            if (escaped) escaped = false;
            else if (code === BACKSLASH) escaped = true;
            else if (code === QUOTE) inString = false;
            continue;
          }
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
              captureParts.push(chunk.slice(sliceStart, i + 1));
              const value =
                captureParts.length === 1
                  ? captureParts[0]
                  : captureParts.join("");
              const kind = captureKind;
              captureParts = null;
              captureKind = null;
              sliceStart = -1;
              if (kind === "metadata") {
                callbacks.onMetadata(JSON.parse(value) as Record<string, unknown>);
              } else if (kind === "message") {
                callbacks.onMessage(
                  JSON.parse(value) as Record<string, unknown>,
                  messages
                );
                messages += 1;
              }
            }
          }
          continue;
        }

        if (inString) {
          if (keyCapture !== null) keyCapture += chunk[i];
          if (escaped) escaped = false;
          else if (code === BACKSLASH) escaped = true;
          else if (code === QUOTE) {
            inString = false;
            if (keyCapture !== null) {
              currentKey = JSON.parse(keyCapture) as string;
              keyCapture = null;
              expectingKey = false;
            }
          }
          continue;
        }

        if (code === QUOTE) {
          inString = true;
          if (depth === 1 && expectingKey) keyCapture = '"';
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
        captureParts.push(chunk.slice(sliceStart));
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

