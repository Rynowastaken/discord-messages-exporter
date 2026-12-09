/**
 * Token persistence through protected storage.
 *
 * Desktop Linux uses Secret Service (secret-tool) and falls back on headless
 * systems to an AES-256-GCM encrypted file (keyed from systemd credentials,
 * DME_TOKEN_KEY, or an auto-generated 0600 keyfile). Windows uses DPAPI,
 * which encrypts the token for the current Windows user and writes the
 * ciphertext to a file. Other platforms keep the token in memory for the life
 * of the server. When spawning helpers, the token is always written to stdin,
 * never to argv, environment, or any log.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { accessSync, constants as fsConstants, mkdirSync } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { RUNS_DIR } from "./paths.js";

export interface StoredToken {
  token: string;
  isBot: boolean;
}

export type TokenStorage = "os-keychain" | "encrypted-file" | "memory";

// Keep the original service name so tokens saved before the rename still load.
const SERVICE = "discord-author-export";
const ACCOUNT = "default";
const LABEL = "Discord Messages Exporter token";
const TOKEN_PATH = join(dirname(RUNS_DIR), "token.enc");
const KEY_PATH = join(dirname(RUNS_DIR), "token.key");
const CREDENTIAL_NAME = "token-key";
const AES_VERSION = "v1";
const AES_IV_BYTES = 12;
const AES_TAG_BYTES = 16;
const AES_AAD = Buffer.from(`${SERVICE}:${ACCOUNT}:${AES_VERSION}`, "utf8");
const DPAPI_ENTROPY = "discord-messages-exporter";
const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-Command"];

const DPAPI_PROTECT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$plain = [Console]::In.ReadToEnd()
$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')
$bytes = [Text.Encoding]::UTF8.GetBytes($plain)
$encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($encrypted)
`;

const DPAPI_UNPROTECT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')
$encoded = [Console]::In.ReadToEnd()
$encrypted = [Convert]::FromBase64String($encoded.Trim())
$plain = [Security.Cryptography.ProtectedData]::Unprotect($encrypted, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Text.Encoding]::UTF8.GetString($plain)
`;

const DPAPI_PROBE = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')
$bytes = [Text.Encoding]::UTF8.GetBytes('probe')
$encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
$plain = [Security.Cryptography.ProtectedData]::Unprotect($encrypted, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Text.Encoding]::UTF8.GetString($plain)
`;

let cachedKind: TokenStorage | null = null;
let initPromise: Promise<TokenStorage> | null = null;

function run(
  command: string,
  args: string[],
  input?: string,
  timeoutMs = 8000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", () => {
      // The tool may exit before reading; the exit code drives the result.
    });
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code);
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function runPowerShell(
  script: string,
  input: string,
  timeoutMs: number
): ReturnType<typeof run> {
  return run(
    "powershell.exe",
    [...POWERSHELL_ARGS, script],
    input,
    timeoutMs
  );
}

function linuxKeychainWorks(): boolean {
  const probeValue = `probe-${process.pid}-${Date.now()}`;
  const write = spawnSync(
    "secret-tool",
    [
      "store",
      "--label",
      "discord-author-export keychain probe",
      "service",
      "__discord_author_export_probe__",
      "account",
      "probe",
    ],
    { input: probeValue, stdio: ["pipe", "ignore", "ignore"], timeout: 4000 }
  );
  let works = write.error === undefined && write.status === 0;
  if (works) {
    const read = spawnSync(
      "secret-tool",
      [
        "lookup",
        "service",
        "__discord_author_export_probe__",
        "account",
        "probe",
      ],
      { encoding: "utf8", timeout: 4000 }
    );
    works =
      read.error === undefined &&
      read.status === 0 &&
      read.stdout.trim() === probeValue;
  }
  spawnSync(
    "secret-tool",
    [
      "clear",
      "service",
      "__discord_author_export_probe__",
      "account",
      "probe",
    ],
    { stdio: "ignore", timeout: 4000 }
  );
  return works;
}

function windowsDpapiWorks(): boolean {
  const probe = spawnSync(
    "powershell.exe",
    [...POWERSHELL_ARGS, DPAPI_PROBE],
    { encoding: "utf8", timeout: 10000, windowsHide: true }
  );
  return (
    probe.error === undefined &&
    probe.status === 0 &&
    probe.stdout.trim() === "probe"
  );
}

async function linuxKeychainWorksAsync(): Promise<boolean> {
  const probeValue = `probe-${process.pid}-${Date.now()}`;
  const write = await run(
    "secret-tool",
    [
      "store",
      "--label",
      "discord-author-export keychain probe",
      "service",
      "__discord_author_export_probe__",
      "account",
      "probe",
    ],
    probeValue,
    4000
  );
  let works = write.code === 0;
  if (works) {
    const read = await run(
      "secret-tool",
      [
        "lookup",
        "service",
        "__discord_author_export_probe__",
        "account",
        "probe",
      ],
      undefined,
      4000
    );
    works = read.code === 0 && read.stdout.trim() === probeValue;
  }
  await run(
    "secret-tool",
    [
      "clear",
      "service",
      "__discord_author_export_probe__",
      "account",
      "probe",
    ],
    undefined,
    4000
  );
  return works;
}

async function windowsDpapiWorksAsync(): Promise<boolean> {
  const probe = await runPowerShell(DPAPI_PROBE, "", 10000);
  return probe.code === 0 && probe.stdout.trim() === "probe";
}

function fileEncryptionWorks(): boolean {
  try {
    const dir = dirname(TOKEN_PATH);
    mkdirSync(dir, { recursive: true });
    accessSync(dir, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function fileEncryptionWorksAsync(): Promise<boolean> {
  try {
    const dir = dirname(TOKEN_PATH);
    await mkdir(dir, { recursive: true });
    await access(dir, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Asynchronously probe protected storage once at startup to avoid blocking the event loop. */
export async function initTokenStorage(): Promise<TokenStorage> {
  if (cachedKind) return cachedKind;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    if (process.platform === "linux") {
      if (await linuxKeychainWorksAsync()) {
        cachedKind = "os-keychain";
      } else {
        cachedKind = (await fileEncryptionWorksAsync())
          ? "encrypted-file"
          : "memory";
      }
    } else if (process.platform === "win32") {
      cachedKind = (await windowsDpapiWorksAsync()) ? "encrypted-file" : "memory";
    } else {
      cachedKind = "memory";
    }
    return cachedKind;
  })();
  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

export function tokenStorage(): TokenStorage {
  if (cachedKind) return cachedKind;
  if (process.platform === "linux") {
    cachedKind = linuxKeychainWorks()
      ? "os-keychain"
      : fileEncryptionWorks()
        ? "encrypted-file"
        : "memory";
    return cachedKind;
  }
  if (process.platform === "win32") {
    cachedKind = windowsDpapiWorks() ? "encrypted-file" : "memory";
    return cachedKind;
  }
  cachedKind = "memory";
  return cachedKind;
}

function parseStoredToken(raw: string): StoredToken | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      token?: unknown;
      is_bot?: unknown;
    };
    if (typeof parsed.token !== "string" || !parsed.token) return null;
    return { token: parsed.token, isBot: Boolean(parsed.is_bot) };
  } catch {
    // Older/plain values are still a token; treat them as a user token.
    return { token: raw, isBot: false };
  }
}

async function readKeychainToken(): Promise<StoredToken | null> {
  const result = await run("secret-tool", [
    "lookup",
    "service",
    SERVICE,
    "account",
    ACCOUNT,
  ]);
  if (result.code !== 0) return null;
  return parseStoredToken(result.stdout.replace(/\r?\n$/, ""));
}

function deriveAesKey(raw: Buffer): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      raw,
      Buffer.from(DPAPI_ENTROPY, "utf8"),
      Buffer.from(`token-enc-${AES_VERSION}`, "utf8"),
      32
    )
  );
}

async function loadOrCreateAesKey(
  createIfMissing: boolean
): Promise<Buffer | null> {
  const credDir = process.env.CREDENTIALS_DIRECTORY?.trim();
  if (credDir) {
    try {
      const raw = await readFile(join(credDir, CREDENTIAL_NAME));
      if (raw.length > 0) return deriveAesKey(raw);
    } catch {
      // Optional systemd credential not provisioned; fall through.
    }
  }

  const envKey = process.env.DME_TOKEN_KEY?.trim();
  if (envKey) {
    return deriveAesKey(Buffer.from(envKey, "utf8"));
  }

  try {
    const existing = await readFile(KEY_PATH, "utf8");
    if (existing.trim()) {
      return deriveAesKey(Buffer.from(existing.trim(), "utf8"));
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }

  if (!createIfMissing) return null;

  const generated = `${randomBytes(32).toString("hex")}\n`;
  try {
    await mkdir(dirname(KEY_PATH), { recursive: true });
    const handle = await open(KEY_PATH, "wx", 0o600);
    try {
      await handle.writeFile(generated, "utf8");
    } finally {
      await handle.close();
    }
    await chmod(KEY_PATH, 0o600);
    return deriveAesKey(Buffer.from(generated.trim(), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const existing = await readFile(KEY_PATH, "utf8");
        if (existing.trim()) {
          return deriveAesKey(Buffer.from(existing.trim(), "utf8"));
        }
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function writeTokenFileAtomic(encoded: string): Promise<boolean> {
  const temp = `${TOKEN_PATH}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await mkdir(dirname(TOKEN_PATH), { recursive: true });
    await writeFile(temp, encoded, { encoding: "utf8", mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, TOKEN_PATH);
    return true;
  } catch {
    await rm(temp, { force: true }).catch(() => undefined);
    return false;
  }
}

async function readAesEncryptedToken(encoded: string): Promise<StoredToken | null> {
  const parts = encoded.trim().split(":");
  if (parts.length !== 4 || parts[0] !== AES_VERSION) return null;
  const key = await loadOrCreateAesKey(false);
  if (!key) return null;
  try {
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const ciphertext = Buffer.from(parts[3], "base64");
    if (iv.length !== AES_IV_BYTES || tag.length !== AES_TAG_BYTES) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(AES_AAD);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
    return parseStoredToken(plain);
  } catch {
    return null;
  }
}

async function readEncryptedToken(): Promise<StoredToken | null> {
  let encoded: string;
  try {
    encoded = await readFile(TOKEN_PATH, "utf8");
  } catch {
    return null;
  }
  if (!encoded.trim()) return null;
  if (process.platform === "win32") {
    const result = await runPowerShell(DPAPI_UNPROTECT, encoded, 20000);
    if (result.code !== 0) return null;
    return parseStoredToken(result.stdout.replace(/\r?\n$/, ""));
  }
  return readAesEncryptedToken(encoded);
}

export async function readStoredToken(): Promise<StoredToken | null> {
  const kind = await initTokenStorage();
  if (kind === "os-keychain") return readKeychainToken();
  if (kind === "encrypted-file") return readEncryptedToken();
  return null;
}

async function writeKeychainToken(value: StoredToken): Promise<boolean> {
  const secret = JSON.stringify({
    token: value.token,
    is_bot: value.isBot,
  });
  const result = await run(
    "secret-tool",
    ["store", "--label", LABEL, "service", SERVICE, "account", ACCOUNT],
    secret,
    15000
  );
  return result.code === 0;
}

async function writeAesEncryptedToken(secret: string): Promise<boolean> {
  const key = await loadOrCreateAesKey(true);
  if (!key) return false;
  const iv = randomBytes(AES_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AES_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const encoded = `${AES_VERSION}:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}\n`;
  return writeTokenFileAtomic(encoded);
}

async function writeEncryptedToken(value: StoredToken): Promise<boolean> {
  const secret = JSON.stringify({
    token: value.token,
    is_bot: value.isBot,
  });
  if (process.platform === "win32") {
    const result = await runPowerShell(DPAPI_PROTECT, secret, 20000);
    if (result.code !== 0) return false;
    const encoded = result.stdout.trim();
    if (!encoded) return false;
    return writeTokenFileAtomic(encoded);
  }
  return writeAesEncryptedToken(secret);
}

export async function writeStoredToken(value: StoredToken): Promise<boolean> {
  const kind = await initTokenStorage();
  if (kind === "os-keychain") return writeKeychainToken(value);
  if (kind === "encrypted-file") return writeEncryptedToken(value);
  return false;
}

export async function clearStoredToken(): Promise<void> {
  const kind = await initTokenStorage();
  if (kind === "os-keychain") {
    await run("secret-tool", [
      "clear",
      "service",
      SERVICE,
      "account",
      ACCOUNT,
    ]);
    return;
  }
  if (kind === "encrypted-file") {
    await rm(TOKEN_PATH, { force: true });
  }
}
