// src/app/(dashboard)/pending/page.tsx
// Global Pending page (openspec add-pending-actions-view D10). Server Component:
// loads the signed-in user's open waits through the pending-actions service for
// the first paint; the client list re-fetches GET /api/pending on notification
// SSE events and after inline actions.

import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { getServerAuthContext } from "@/lib/auth-server";
import { getPendingActions } from "@/services/pending-actions.service";
import { PendingList } from "./pending-list";

interface PageProps {
  searchParams: Promise<{ project?: string }>;
}

export default async function PendingPage({ searchParams }: PageProps) {
  const auth = await getServerAuthContext();
  if (!auth) redirect("/login");

  const { project } = await searchParams;
  const t = await getTranslations("pending");
  const { items } = await getPendingActions(auth);

  return (
    <div className="flex flex-col gap-6 p-4 md:p-8">
      <div>
        <h1 className="text-2xl font-semibold text-foreground">{t("title")}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      <PendingList initialItems={items} initialProjectUuid={project ?? null} />
    </div>
  );
}
