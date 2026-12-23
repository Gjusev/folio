"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/client/api";
import { useI18n } from "@/lib/i18n/client";

export function DeleteAccount() {
  const { t } = useI18n();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("DELETE", "/api/account", { password });
      localStorage.clear();
      router.replace("/");
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">{t("settings.delete.title")}</h2>
      <p className="max-w-2xl text-sm text-muted">{t("settings.delete.desc")}</p>
      {!open ? (
        <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
          {t("settings.delete.start")}
        </button>
      ) : (
        <form onSubmit={submit} className="max-w-sm space-y-3">
          <label className="block">
            <span className="label">{t("settings.delete.password")}</span>
            <input
              type="password"
              className="input"
              autoComplete="current-password"
              required
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          {error && (
            <p
              role="alert"
              className="rounded-lg bg-[var(--pill-negative-bg)] px-3 py-2 text-sm text-[var(--pill-negative-ink)]"
            >
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
              {t("settings.delete.confirm")}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>
              {t("common.cancel")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
