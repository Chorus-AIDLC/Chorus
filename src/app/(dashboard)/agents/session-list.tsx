"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import type { DashboardSession } from "@/services/agent-dashboard.service";

const linkClassName = "max-w-full text-primary underline-offset-4 [overflow-wrap:anywhere] hover:underline";

export function SessionList({ sessions }: { sessions: DashboardSession[] }) {
  const t = useTranslations("agentsDashboard");

  if (!sessions.length) return <p className="text-sm text-muted-foreground">{t("noSessions")}</p>;

  return (
    <ul className="space-y-2 text-sm">
      {sessions.map((session, index) => (
        <li key={session.sessionUuid} className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">{t("session", { number: index + 1 })}</span>
            {session.stale && <Badge variant="warning">{t("stale")}</Badge>}
          </div>
          {session.checkins.length === 0 ? (
            <p className="text-muted-foreground">{t("noCheckins")}</p>
          ) : (
            <ul className="space-y-1">
              {session.checkins.map((checkin) => (
                <li key={checkin.taskUuid} className="flex flex-col items-start">
                  {checkin.taskTitle === null ? (
                    <span className="text-muted-foreground">{t("privateTask")}</span>
                  ) : (
                    <Link className={linkClassName} href={`/projects/${checkin.projectUuid}/tasks/${checkin.taskUuid}`}>
                      {checkin.taskTitle}
                    </Link>
                  )}
                  {checkin.ideaUuid && checkin.ideaTitle !== null && (
                    <Link
                      className={linkClassName}
                      href={`/projects/${checkin.ideaProjectUuid ?? checkin.projectUuid}/dashboard?panel=${checkin.ideaUuid}`}
                    >
                      {checkin.ideaTitle}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}
