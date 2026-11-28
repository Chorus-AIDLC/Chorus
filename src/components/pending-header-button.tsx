"use client";

import Link from "next/link";
import { Inbox } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { usePendingCount } from "@/contexts/pending-count-context";

// Mobile-header entry to /pending (the sidebar lives in a drawer below md, and
// inside project pages it shows project nav only). Badge hidden at zero.
export function PendingHeaderButton() {
  const t = useTranslations();
  const { count } = usePendingCount();
  return (
    <Button
      asChild
      variant="ghost"
      size="icon"
      className="relative h-8 w-8 text-muted-foreground hover:text-foreground"
    >
      <Link href="/pending" aria-label={t("nav.pending")} data-testid="pending-header-button">
        <Inbox className="h-4 w-4" />
        {count > 0 && (
          <span
            data-testid="pending-header-badge"
            className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground tabular-nums"
          >
            {count > 99 ? "99+" : count}
          </span>
        )}
      </Link>
    </Button>
  );
}
