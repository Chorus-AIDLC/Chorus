// src/components/swarm/swarm-format.ts
// Locale-aware formatting for the swarm UI. Dates and numbers go through next-intl's
// formatter (the APP locale, never the browser default); relative times and durations
// are translated strings; enum codes go through `swarm.codes.*` with a translated
// fallback, so no raw server code or hardcoded glue reaches the page.

import { useMemo } from "react";
import { useFormatter, useTranslations } from "next-intl";

type T = ReturnType<typeof useTranslations>;

/** Translate a server-side enum code under `swarm.codes.<group>`; unknown codes get a translated wrapper. */
export function codeLabel(
  t: T,
  group: "reason" | "worktree" | "readonly" | "budget" | "isolation",
  code: string | null | undefined,
): string {
  if (!code) return t("none");
  const key = `codes.${group}.${code}`;
  return t.has(key) ? t(key) : t("codes.unknown", { code });
}

/** A known enum value through i18n (`<group>.<value>`); anything else gets the translated unknown wrapper. */
export function enumLabel(t: T, group: string, value: string): string {
  const key = `${group}.${value}`;
  return t.has(key) ? t(key) : t("codes.unknown", { code: value });
}

/** The viewer's own zone (the shell's intl provider sets none; the swarm views render client-side only). */
const localTimeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

export function useSwarmFormat() {
  const t = useTranslations("swarm");
  const format = useFormatter();
  return useMemo(() => {
    const ago = (iso: string | null | undefined, now: number): string => {
      if (!iso) return t("time.never");
      const sec = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
      if (sec < 60) return t("time.secondsAgo", { count: sec });
      if (sec < 3600) return t("time.minutesAgo", { count: Math.floor(sec / 60) });
      if (sec < 86_400) return t("time.hoursAgo", { count: Math.floor(sec / 3600) });
      return t("time.daysAgo", { count: Math.floor(sec / 86_400) });
    };
    const seconds = (sec: number): string => {
      const s = Math.max(0, Math.round(sec));
      if (s < 60) return t("time.seconds", { count: s });
      if (s < 3600) return t("time.minutes", { count: Math.floor(s / 60) });
      if (s >= 86_400) return t("time.daysHours", { days: Math.floor(s / 86_400), hours: Math.floor((s % 86_400) / 3600) });
      return t("time.hoursMinutes", { hours: Math.floor(s / 3600), minutes: Math.floor((s % 3600) / 60) });
    };
    const duration = (fromIso: string | null | undefined, toIso: string | null | undefined, now: number): string => {
      if (!fromIso) return t("none");
      return seconds(((toIso ? Date.parse(toIso) : now) - Date.parse(fromIso)) / 1000);
    };
    const until = (iso: string | null | undefined, now: number): string | null => {
      if (!iso) return null;
      const sec = (Date.parse(iso) - now) / 1000;
      return sec > 0 ? seconds(sec) : null;
    };
    const dateTime = (iso: string | null | undefined): string =>
      iso ? format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short", timeZone: localTimeZone() }) : t("none");
    const time = (iso: string | null | undefined): string =>
      iso ? format.dateTime(new Date(iso), { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: localTimeZone() }) : t("none");
    const number = (n: number | null | undefined): string => (n === null || n === undefined ? t("none") : format.number(n));
    /** "412k" style token count. */
    const compact = (n: number): string => format.number(n, { notation: "compact", maximumFractionDigits: 1 });
    const usd = (n: number): string => format.number(n, { style: "currency", currency: "USD", maximumFractionDigits: 2 });
    return { ago, duration, seconds, until, dateTime, time, number, compact, usd };
  }, [t, format]);
}

export type SwarmFormat = ReturnType<typeof useSwarmFormat>;
