import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

export function SwarmRetry({ message, onRetry }: { message: string; onRetry: () => void }) {
  const t = useTranslations("swarm");
  return (
    <div role="alert" className="space-y-2 text-xs">
      <p className="text-destructive">{message}</p>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>{t("ux.retry")}</Button>
    </div>
  );
}
