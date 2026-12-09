"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useAccounts } from "./AccountsProvider";
import { isAccountsCapable } from "@/lib/accounts";
import { ConfirmDialog } from "./ConfirmDialog";

type Mode = "create" | "unlock" | "cloud";

function pinStrength(pin: string): { score: 0 | 1 | 2 | 3 | 4; label: string; color: string } {
  if (pin.length === 0) return { score: 0, label: "empty", color: "bg-ink-700" };
  let score = 0;
  if (pin.length >= 4) score++;
  if (pin.length >= 8) score++;
  if (/[A-Z]/.test(pin) && /[a-z]/.test(pin)) score++;
  if (/\d/.test(pin) && /[^A-Za-z0-9]/.test(pin)) score++;
  const labels = ["empty", "too short", "weak", "okay", "strong"];
  const colors = ["bg-ink-700", "bg-danger", "bg-danger", "bg-warn", "bg-neon"];
  return { score: score as 0 | 1 | 2 | 3 | 4, label: labels[score], color: colors[score] };
}

export function LoginScreen() {
  const { capable, accounts, create, unlock, ready, remove, cloudReady, cloudUnlock } =
    useAccounts();
  const [mode, setMode] = useState<Mode>("create");
  const [username, setUsername] = useState("");
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPin, setShowPin] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [hydratedOnce, setHydratedOnce] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const usernameRef = useRef<HTMLInputElement | null>(null);
  const pinRef = useRef<HTMLInputElement | null>(null);

  const strength = useMemo(() => pinStrength(pin), [pin]);

  useEffect(() => {
    if (!selectedId && accounts[0]) setSelectedId(accounts[0].id);
  }, [accounts, selectedId]);

  useEffect(() => {
    if (ready && !hydratedOnce) {
      setHydratedOnce(true);
      if (accounts.length > 0) setMode("unlock");
    }
  }, [ready, accounts.length, hydratedOnce]);

  useEffect(() => {
    if (mode === "create" || mode === "cloud") {
      setTimeout(() => usernameRef.current?.focus(), 50);
    } else {
      setTimeout(() => pinRef.current?.focus(), 50);
    }
  }, [mode]);

  if (!ready) {
    return (
      <div className="grid min-h-screen place-items-center bg-ink-950 text-mute">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-neon border-t-transparent" />
          <span className="text-xs">Loading…</span>
        </div>
      </div>
    );
  }

  if (!capable && !isAccountsCapable()) {
    return (
      <div className="grid min-h-screen place-items-center bg-ink-950 p-6 text-zinc-100">
        <div className="max-w-md rounded border border-danger/40 bg-danger/10 p-4 text-sm text-danger">
          This browser does not support the cryptographic APIs needed to keep accounts isolated. Update to a modern Chrome, Edge, Firefox, Safari, or the in-app browser of Phantom / Solflare.
        </div>
      </div>
    );
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "create") {
        if (username.trim().length < 2) {
          setError("Username must be at least 2 characters.");
          return;
        }
        if (pin.length < 4) {
          setError("PIN must be at least 4 characters.");
          return;
        }
        if (pin !== confirmPin) {
          setError("PIN entries do not match.");
          return;
        }
        const r = await create({ username, pin });
        if (!r.ok) setError(r.error);
        else {
          setPin("");
          setConfirmPin("");
        }
      } else if (mode === "cloud") {
        if (username.trim().length < 2) {
          setError("Enter the username you used on the other device.");
          return;
        }
        if (pin.length < 4) {
          setError("PIN must be at least 4 characters.");
          return;
        }
        const r = await cloudUnlock({ username: username.trim(), pin });
        if (!r.ok) setError(r.error);
        else setPin("");
      } else {
        if (!selectedId) {
          setError("Pick an account first.");
          return;
        }
        const r = await unlock({ accountId: selectedId, pin });
        if (!r.ok) setError(r.error);
        else setPin("");
      }
    } finally {
      setBusy(false);
    }
  }

  const existingAccounts = accounts;
  const deleteAccount =
    deleteTarget ? existingAccounts.find((a) => a.id === deleteTarget) ?? null : null;

  const features = [
    {
      icon: "◆",
      title: "Fee-aware position sizing",
      desc: "Size after ATA rent, priority fees and price impact — not before.",
    },
    {
      icon: "◎",
      title: "Every token tradable",
      desc: "Pump curve, pump-amm and Jupiter routing in one panel.",
    },
    {
      icon: "↯",
      title: "Live risk stack",
      desc: "TP/SL, trailing stops, loss caps and a bot that respects them.",
    },
    {
      icon: "☁",
      title: "Encrypted backup",
      desc: cloudReady
        ? "PIN-wrapped vault and AES-GCM snapshots stored in Neon."
        : "Local-first. Add DATABASE_URL to turn on cloud backup.",
    },
  ];

  return (
    <div className="relative grid min-h-screen place-items-center overflow-hidden bg-ink-950 px-4 py-8 text-zinc-100 app-backdrop">
      <div
        aria-hidden
        className="pointer-events-none absolute -top-32 left-1/2 h-[420px] w-[420px] -translate-x-1/2 rounded-full bg-neon/15 blur-[120px]"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute -bottom-32 right-1/4 h-[320px] w-[320px] rounded-full bg-info/10 blur-[100px]"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 grid-bg opacity-30"
      />
      <div className="relative grid w-full max-w-5xl gap-6 lg:grid-cols-[1.05fr_0.95fr] lg:items-center lg:gap-10">
        <section className="space-y-5 text-center lg:text-left">
          <p className="inline-flex items-center gap-2 rounded-full border border-neon/30 bg-neon/5 px-3 py-1 font-mono text-[10px] uppercase tracking-widest text-neon">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-neon live-pulse" />
            Local-first · PIN-encrypted · Optional cloud
          </p>
          <div>
            <h1 className="text-4xl font-semibold tracking-[0.16em] sm:text-5xl">
              <span className="text-gradient">PUMP</span>{" "}
              <span className="text-white">TRADER</span>
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-mute lg:mx-0">
              A fee-aware pump.fun terminal with a real risk stack. Each account keeps its own
              positions, settings, bot and history — one account can never read or stop another.
            </p>
          </div>
          <ul className="mx-auto grid max-w-md gap-2 text-left sm:grid-cols-2 lg:mx-0 lg:max-w-none lg:grid-cols-1">
            {features.map((f) => (
              <li
                key={f.title}
                className="flex items-start gap-2.5 rounded-lg border border-line/70 bg-ink-900/60 px-3 py-2"
              >
                <span aria-hidden className="mt-0.5 font-mono text-sm text-neon">
                  {f.icon}
                </span>
                <span className="min-w-0">
                  <span className="block font-mono text-[11px] font-semibold text-white">
                    {f.title}
                  </span>
                  <span className="block text-[11px] leading-snug text-mute">{f.desc}</span>
                </span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap justify-center gap-1.5 lg:justify-start">
            {["Pump curve", "Pump-AMM", "Jupiter", "Paper mode", "Mainnet"].map((tag) => (
              <span
                key={tag}
                className="rounded-full border border-line bg-ink-850 px-2 py-0.5 font-mono text-[10px] uppercase tracking-widest text-mute"
              >
                {tag}
              </span>
            ))}
          </div>
        </section>

        <div className="relative space-y-3">
        {existingAccounts.length > 0 ? (
          <div className="flex rounded-lg border border-line bg-ink-850 p-1 font-mono text-xs">
            <button
              type="button"
              className={`press flex-1 rounded-md px-3 py-2 transition-colors ${
                mode === "unlock"
                  ? "bg-neon/10 text-neon shadow-[inset_0_0_0_1px_rgba(57,255,136,0.4)]"
                  : "text-mute hover:text-white"
              }`}
              onClick={() => {
                setMode("unlock");
                setError(null);
              }}
            >
              Unlock
            </button>
            <button
              type="button"
              className={`press flex-1 rounded-md px-3 py-2 transition-colors ${
                mode === "create"
                  ? "bg-info/10 text-info shadow-[inset_0_0_0_1px_rgba(72,167,255,0.4)]"
                  : "text-mute hover:text-white"
              }`}
              onClick={() => {
                setMode("create");
                setError(null);
              }}
            >
              Create
            </button>
          </div>
        ) : null}

        {cloudReady ? (
          <button
            type="button"
            onClick={() => {
              setMode(
                mode === "cloud"
                  ? existingAccounts.length > 0
                    ? "unlock"
                    : "create"
                  : "cloud",
              );
              setError(null);
            }}
            className="press flex w-full items-center justify-center gap-2 rounded-lg border border-info/40 bg-info/5 px-3 py-2 font-mono text-[11px] text-info hover:bg-info/10"
          >
            ☁ {mode === "cloud" ? "Back to local accounts" : "Restore from a cloud backup"}
          </button>
        ) : null}

        <form
          onSubmit={submit}
          className="relative space-y-3 overflow-hidden rounded-xl border border-line glass-strong p-4 shadow-2xl"
        >
          <div
            aria-hidden
            className="pointer-events-none absolute -top-16 -right-16 h-36 w-36 rounded-full bg-neon/10 blur-3xl"
          />
          <div className="relative space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="font-mono text-[10px] uppercase tracking-widest text-neon">
                {mode === "create"
                  ? "New account"
                  : mode === "cloud"
                    ? "Cloud restore"
                    : "Welcome back"}
              </p>
              <h2 className="mt-0.5 text-lg font-semibold text-white">
                {mode === "create"
                  ? "Create your account"
                  : mode === "cloud"
                    ? "Restore an encrypted account"
                    : "Unlock your account"}
              </h2>
            </div>
            <span className="rounded border border-line bg-ink-850 px-1.5 py-0.5 font-mono text-[10px] text-mute">
              PIN
            </span>
          </div>
          {mode === "unlock" ? (
            <div className="space-y-2">
              <span className="block font-mono text-[10px] uppercase tracking-widest text-mute">Account</span>
              <ul className="grid grid-cols-2 gap-2">
                {existingAccounts.map((a) => {
                  const active = selectedId === a.id;
                  return (
                    <li key={a.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedId(a.id);
                          setError(null);
                          setTimeout(() => pinRef.current?.focus(), 50);
                        }}
                        className={`press w-full rounded-lg border px-2 py-2 text-left transition-colors ${
                          active
                            ? "border-neon bg-neon/10 text-neon shadow-[inset_0_0_0_1px_rgba(57,255,136,0.3)]"
                            : "border-line bg-ink-850 text-mute hover:border-neon/60"
                        }`}
                      >
                        <p className="truncate text-sm">@{a.username}</p>
                        <p className="font-mono text-[10px] text-mute">
                          {new Date(a.lastAt).toLocaleDateString()}
                        </p>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {mode === "create" || mode === "cloud" ? (
            <label className="block">
              <span className="block font-mono text-[10px] uppercase tracking-widest text-mute">
                {mode === "cloud" ? "Cloud username" : "Username"}
              </span>
              <input
                ref={usernameRef}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="e.g. alice"
                className="mt-1 w-full rounded-lg border border-line bg-ink-850 px-3 py-2.5 font-mono text-sm focus:border-neon focus:outline-none"
                maxLength={24}
                autoComplete="username"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                inputMode="text"
              />
            </label>
          ) : null}

          <label className="block">
            <span className="flex items-center justify-between font-mono text-[10px] uppercase tracking-widest text-mute">
              <span>{mode === "create" ? "Create a PIN" : "PIN"}</span>
              {pin.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setShowPin((s) => !s)}
                  className="press rounded px-1 font-mono text-[10px] normal-case text-mute hover:text-neon"
                >
                  {showPin ? "hide" : "show"}
                </button>
              ) : null}
            </span>
            <input
              ref={pinRef}
              type={showPin ? "text" : "password"}
              autoComplete={mode === "create" ? "new-password" : "current-password"}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={pin}
              onChange={(e) => {
                setPin(e.target.value);
                setError(null);
              }}
              onKeyUp={(e) => setCapsLock(e.getModifierState?.("CapsLock") ?? false)}
              onBlur={() => setCapsLock(false)}
              minLength={4}
              maxLength={64}
              className="mt-1 w-full rounded-lg border border-line bg-ink-850 px-3 py-2.5 font-mono text-sm focus:border-neon focus:outline-none"
              aria-describedby="pin-strength"
            />
            {capsLock ? (
              <p className="mt-1 font-mono text-[10px] uppercase tracking-widest text-warn" role="status">
                ⚠ Caps Lock is on
              </p>
            ) : null}
            {mode === "create" && pin.length > 0 ? (
              <div id="pin-strength" className="mt-1.5 flex items-center gap-2">
                <div className="flex h-1 flex-1 gap-1">
                  {[1, 2, 3, 4].map((i) => (
                    <div
                      key={i}
                      className={`flex-1 rounded transition-colors ${
                        i <= strength.score ? strength.color : "bg-ink-700"
                      }`}
                    />
                  ))}
                </div>
                <span className="font-mono text-[10px] uppercase tracking-widest text-mute">
                  {strength.label}
                </span>
              </div>
            ) : null}
            {mode === "unlock" ? (
              <p className="mt-1 text-[11px] text-mute">Enter this account&apos;s PIN. After 15 minutes of inactivity the account auto-locks.</p>
            ) : mode === "cloud" ? (
              <p className="mt-1 text-[11px] text-mute">
                Use the username and PIN from your other device. The PIN unlocks the encrypted
                backup on this device — it is never sent anywhere.
              </p>
            ) : null}
          </label>

          {mode === "create" ? (
            <label className="block">
              <span className="block font-mono text-[10px] uppercase tracking-widest text-mute">Confirm PIN</span>
              <input
                type={showPin ? "text" : "password"}
                autoComplete="new-password"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={confirmPin}
                onChange={(e) => {
                  setConfirmPin(e.target.value);
                  setError(null);
                }}
                onKeyUp={(e) => setCapsLock(e.getModifierState?.("CapsLock") ?? false)}
                onBlur={() => setCapsLock(false)}
                minLength={4}
                maxLength={64}
                className="mt-1 w-full rounded-lg border border-line bg-ink-850 px-3 py-2.5 font-mono text-sm focus:border-neon focus:outline-none"
              />
              {confirmPin.length > 0 ? (
                <p
                  className={`mt-1 font-mono text-[10px] uppercase tracking-widest ${
                    confirmPin === pin ? "text-neon" : "text-danger"
                  }`}
                  role="status"
                >
                  {confirmPin === pin ? "✓ PINs match" : "✗ PINs don't match yet"}
                </p>
              ) : null}
              {capsLock ? (
                <p className="mt-1 font-mono text-[10px] uppercase tracking-widest text-warn" role="status">
                  ⚠ Caps Lock is on
                </p>
              ) : null}
            </label>
          ) : null}

          {error ? (
            <p
              role="alert"
              className="press rounded-md border border-danger/40 bg-danger/10 p-2 text-xs text-danger"
            >
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={busy}
            className="press relative w-full overflow-hidden rounded-lg border border-neon/50 bg-gradient-to-r from-neon to-emerald-400 py-3 font-mono text-sm font-semibold text-ink-950 shadow-[0_0_18px_-4px_rgba(57,255,136,0.5)] disabled:opacity-40"
          >
            {busy ? (
              <span className="inline-flex items-center gap-2">
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-ink-950 border-t-transparent" />
                Working…
              </span>
            ) : mode === "create" ? (
              "Create account"
            ) : mode === "cloud" ? (
              "Restore & unlock"
            ) : (
              "Unlock"
            )}
          </button>

          {mode === "unlock" && selectedId ? (
            <button
              type="button"
              onClick={() => setDeleteTarget(selectedId)}
              className="press w-full rounded-lg border border-line bg-ink-850 px-3 py-1.5 font-mono text-[11px] text-mute hover:border-danger hover:text-danger"
            >
              Delete this account
            </button>
          ) : null}
          </div>
        </form>

        {existingAccounts.length > 0 ? (
          <details className="rounded-xl border border-line bg-ink-850 p-3 text-xs text-mute">
            <summary className="press flex cursor-pointer list-none items-center justify-between font-mono text-[10px] uppercase tracking-widest">
              <span>Accounts on this device ({existingAccounts.length})</span>
              <span className="text-mute">show</span>
            </summary>
            <ul className="mt-2 space-y-1">
              {existingAccounts.map((a) => (
                <li key={a.id} className="flex items-center justify-between">
                  <span className="truncate font-mono">@{a.username}</span>
                  <span className="font-mono text-[11px] text-mute">
                    {new Date(a.lastAt).toLocaleDateString()}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-[11px]">
              Each account is its own island. Positions, settings, the bot, and the trade log are
              scoped per account. Switching accounts locks the previous one.
            </p>
          </details>
        ) : null}

          <p className="rounded-lg border border-warn/30 bg-warn/5 px-3 py-2 text-center text-[11px] text-warn">
            Not financial advice. Most pump.fun coins go to zero. You are responsible for every trade.
          </p>
        </div>
      </div>

      <ConfirmDialog
        open={!!deleteAccount}
        title={deleteAccount ? `Delete @${deleteAccount.username}?` : "Delete account?"}
        body={
          <div className="space-y-1">
            <p>
              This permanently removes the account and all of its data from this device:
            </p>
            <ul className="list-disc space-y-0.5 pl-5">
              <li>Positions, settings, TP/SL, profile</li>
              <li>Bot log, closed trades, equity curve</li>
              <li>Notifications, alerts, bankroll config</li>
            </ul>
            <p className="text-warn">There is no recovery. Make sure you have a backup export if you need one.</p>
          </div>
        }
        confirmLabel="Delete forever"
        danger
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) {
            remove(deleteTarget);
            setSelectedId(null);
          }
          setDeleteTarget(null);
        }}
      />
    </div>
  );
}