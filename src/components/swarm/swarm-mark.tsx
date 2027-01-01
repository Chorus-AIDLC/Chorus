import { forwardRef } from "react";
import type { LucideProps } from "lucide-react";
import { cn } from "@/lib/utils";

export const SwarmMark = forwardRef<SVGSVGElement, LucideProps>(function SwarmMark({ size = 16, className, ...props }, ref) {
  return (
    <svg ref={ref} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" className={cn("shrink-0 text-swarm", className)} {...props} aria-hidden="true">
      <path d="m12 2 5 3v6l-5 3-5-3V5zM7 11l-5 3v6l5 3 5-3v-6m5-3 5 3v6l-5 3-5-3" />
    </svg>
  );
});
