import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ClipboardPaste,
  Eye,
  EyeOff,
  KeyRound,
  ShieldCheck,
  X,
} from "lucide-react";
import { api } from "../api";
import type { TokenStatus } from "../types";

interface TokenPromptProps {
  open: boolean;
  onClose: () => void;
  onConnected: (status: TokenStatus) => void;
}

export default function TokenPrompt({
  open,
  onClose,
  onConnected,
}: TokenPromptProps) {
  const [status, setStatus] = useState<TokenStatus | null>(null);
  const [token, setToken] = useState("");
  const [isBot, setIsBot] = useState(true);
  const [remember, setRemember] = useState(true);
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setError(null);
    setToken("");
    setVisible(false);
    void api
      .tokenStatus()
      .then((value) => {
        if (cancelled) return;
        setStatus(value);
        setIsBot(value.configured ? value.is_bot : true);
        setRemember(
          value.storage === "os-keychain" || value.storage === "encrypted-file"
        );
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    const timer = window.setTimeout(() => inputRef.current?.focus(), 60);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    const shell = document.querySelector(".shell");
    shell?.setAttribute("inert", "");
    window.addEventListener("keydown", onKey);
    return () => {
      shell?.removeAttribute("inert");
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKey);
      previouslyFocused?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  const keychain = status?.storage === "os-keychain";
  const encryptedFile = status?.storage === "encrypted-file";
  const canRemember = keychain || encryptedFile;
  const storageLabel = keychain
    ? "Saved in the OS keychain"
    : encryptedFile
      ? "Encrypted on this device"
      : "No secure storage — memory only";
  const envConfigured = status?.source === "env";
  const stored = status?.source === "stored";

  async function connect() {
    if (!token.trim()) {
      setError("Paste a Discord token first.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await api.setToken(token.trim(), isBot, remember);
      setToken("");
      onConnected(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function pasteToken() {
    try {
      const text = await navigator.clipboard.readText();
      setToken(text.trim());
      setError(null);
      inputRef.current?.focus();
    } catch {
      setError("Clipboard access was blocked. Paste with Ctrl+V instead.");
    }
  }

  async function forget() {
    setLoading(true);
    setError(null);
    try {
      const result = await api.clearToken();
      setStatus(result);
      onConnected(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className="token-gate"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="token-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tokenTitle"
        aria-describedby="tokenCopy"
        ref={dialogRef}
      >
        <div className="token-dialog-head">
          <span className="token-icon" aria-hidden="true">
            <KeyRound size={20} strokeWidth={1.5} />
          </span>
          <div>
            <span className="module-kicker">Discord connection</span>
            <h2 id="tokenTitle">Connect your account</h2>
          </div>
          <button
            type="button"
            className="token-close"
            aria-label="Close token prompt"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>

        <p className="token-copy" id="tokenCopy">
          The token lets the local server read the servers and messages you can
          already see. It is sent only to this machine.
        </p>

        {envConfigured ? (
          <>
            <div className="token-status-card">
              <ShieldCheck size={17} strokeWidth={1.5} aria-hidden="true" />
              <div>
                <strong>
                  Configured by the server
                  {status?.is_bot ? " (Bot token)" : " (User token)"}
                </strong>
                <span>
                  {status?.is_bot
                    ? "DISCORD_BOT_TOKEN / DISCORD_TOKEN is set in the service environment."
                    : "DISCORD_TOKEN is set as a user token. Prefer DISCORD_BOT_TOKEN in the service environment."}
                </span>
              </div>
            </div>
            {!status?.is_bot ? (
              <div className="user-token-warning" role="alert">
                <span className="user-token-warning-icon" aria-hidden="true">
                  <AlertTriangle size={17} strokeWidth={1.6} />
                </span>
                <div className="user-token-warning-copy">
                  <strong>User token risk — switch to a Bot Token</strong>
                  <p>
                    Automating a user account (&ldquo;self-botting&rdquo;) violates
                    Discord&apos;s Terms of Service and can trigger
                    platform-manipulation enforcement, account strikes, or
                    suspension, in addition to token exposure risk.
                  </p>
                  <p>
                    <strong>Recommended:</strong> configure{" "}
                    <code>DISCORD_BOT_TOKEN</code> instead (Developer Portal → Bot →
                    Enable <em>Message Content Intent</em> → Invite with{" "}
                    <em>View Channel</em> + <em>Read Message History</em>).
                  </p>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <>
            <div className="token-field">
              <label className="token-field-label" htmlFor="discordToken">
                Discord token
                <span className="token-required">required</span>
              </label>
              <div className="token-input">
                <KeyRound
                  size={16}
                  strokeWidth={1.5}
                  aria-hidden="true"
                  className="token-input-icon"
                />
                <input
                  id="discordToken"
                  ref={inputRef}
                  type={visible ? "text" : "password"}
                  value={token}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Paste your token"
                  aria-describedby="tokenHelp"
                  onChange={(event) => setToken(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (token.trim()) void connect();
                    }
                  }}
                />
                <button
                  type="button"
                  className="token-input-action"
                  aria-label={visible ? "Hide token" : "Show token"}
                  title={visible ? "Hide token" : "Show token"}
                  onClick={() => setVisible((value) => !value)}
                >
                  {visible ? (
                    <EyeOff size={15} strokeWidth={1.5} />
                  ) : (
                    <Eye size={15} strokeWidth={1.5} />
                  )}
                </button>
                <button
                  type="button"
                  className="token-input-action token-paste"
                  onClick={() => void pasteToken()}
                >
                  <ClipboardPaste size={14} strokeWidth={1.5} aria-hidden="true" />
                  Paste
                </button>
              </div>
              <span className="token-help" id="tokenHelp">
                Bot tokens are recommended (leading &ldquo;Bot &rdquo; prefix is
                stripped automatically). User tokens are sent as-is.
              </span>
            </div>

            <fieldset className="token-segment">
              <legend>Token type</legend>
              <div>
                <button
                  type="button"
                  aria-pressed={isBot}
                  onClick={() => setIsBot(true)}
                >
                  Bot
                  <span className="token-rec-badge">Recommended</span>
                </button>
                <button
                  type="button"
                  aria-pressed={!isBot}
                  onClick={() => setIsBot(false)}
                >
                  User
                </button>
              </div>
            </fieldset>

            {!isBot ? (
              <div className="user-token-warning" role="alert">
                <span className="user-token-warning-icon" aria-hidden="true">
                  <AlertTriangle size={17} strokeWidth={1.6} />
                </span>
                <div className="user-token-warning-copy">
                  <strong>User token warning — self-botting risk</strong>
                  <p>
                    Automating a user account (&ldquo;self-botting&rdquo;) violates
                    Discord&apos;s Terms of Service and can lead to
                    platform-manipulation enforcement, account strikes, or
                    suspension, plus token exposure risk.
                  </p>
                  <p>
                    We strongly recommend using a <strong>Bot Token</strong>{" "}
                    (Developer Portal → Bot → Enable{" "}
                    <em>Message Content Intent</em> → Invite with{" "}
                    <em>View Channel</em> + <em>Read Message History</em>).
                  </p>
                  <button
                    type="button"
                    className="soft-button user-token-warning-cta"
                    onClick={() => setIsBot(true)}
                  >
                    Switch to Bot token
                  </button>
                </div>
              </div>
            ) : null}

            <label
              className={`token-remember${canRemember ? "" : " token-remember--disabled"}`}
              title={
                canRemember
                  ? encryptedFile
                    ? "Save in an encrypted file on this device"
                    : "Save in the operating system keychain"
                  : "No secure storage is available on this server"
              }
            >
              <span className="token-remember-icon" aria-hidden="true">
                <ShieldCheck size={17} strokeWidth={1.5} />
              </span>
              <span className="token-remember-copy">
                <strong>Remember on this device</strong>
                <small>{storageLabel}</small>
              </span>
              <input
                type="checkbox"
                className="token-switch"
                checked={remember && canRemember}
                disabled={!canRemember}
                onChange={(event) => setRemember(event.target.checked)}
              />
            </label>

            <details className="token-help-box">
              <summary>Bot setup checklist &amp; limitations</summary>
              <ul className="token-help-list">
                <li>
                  <strong>Get a Bot Token:</strong> Discord Developer Portal →
                  your app → <em>Bot</em> → <em>Reset Token</em>.
                </li>
                <li>
                  <strong>Enable Message Content Intent:</strong> under{" "}
                  <em>Privileged Gateway Intents</em>, toggle{" "}
                  <em>Message Content Intent</em> on so message text is
                  readable.
                </li>
                <li>
                  <strong>Invite permissions:</strong> invite the bot with{" "}
                  <em>View Channel</em> and <em>Read Message History</em>.
                </li>
                <li>
                  <strong>Bot limitations:</strong> bots cannot read DMs and
                  only see servers they are invited to. Channels without read
                  access are gracefully skipped as <code>no_access</code>, and
                  message search counts are unavailable in bot mode.
                </li>
              </ul>
            </details>

            {stored ? (
              <div className="token-saved-row">
                <span>An existing token is saved on this device.</span>
                <button
                  type="button"
                  className="soft-button"
                  onClick={() => void forget()}
                  disabled={loading}
                >
                  Forget saved token
                </button>
              </div>
            ) : null}

            {error ? (
              <p className="token-error" role="alert">
                {error}
              </p>
            ) : null}

            <div className="token-actions">
              <button
                type="button"
                className="primary-button"
                onClick={() => void connect()}
                disabled={loading || !token.trim()}
              >
                <KeyRound size={16} strokeWidth={1.5} aria-hidden="true" />
                {loading ? "Connecting…" : "Connect"}
              </button>
              <button
                type="button"
                className="soft-button"
                onClick={onClose}
              >
                Browse without a token
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
