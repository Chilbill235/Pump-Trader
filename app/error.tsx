"use client";

import { useEffect } from "react";

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("App error:", error);
  }, [error]);

  return (
    <div className="app-backdrop grid min-h-screen place-items-center p-4">
      <div className="panel w-full max-w-md p-6">
        <span className="chip-danger">Unexpected error</span>
        <h2 className="mt-3 text-xl font-semibold text-white">Something went wrong</h2>
        <p className="mt-2 text-sm leading-relaxed text-mute">
          The dashboard hit an unexpected error. Your positions and settings are stored locally
          and are safe.
        </p>
        {error.message && (
          <pre className="mt-4 max-h-40 overflow-auto rounded-lg border border-danger/25 bg-ink-950/80 p-3 font-mono text-[11px] text-danger scroll-thin">
            {error.message}
          </pre>
        )}
        <button type="button" onClick={reset} className="btn-primary mt-5 w-full">
          Try again
        </button>
      </div>
    </div>
  );
}
