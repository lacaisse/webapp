// SPDX-License-Identifier: AGPL-3.0-or-later
import { AlertTriangle, CheckCircle2, Info, XOctagon } from "lucide-react";
import type { ReactNode } from "react";

import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// One state of a signing-host page: a heading, its text and the actions that
// fit. Errors are announced (role=alert), results as status. The heading has
// the id the pages move focus to when the state changes (useFocusOnChange).

export const STATE_HEADING_ID = "signing-state-heading";

export type Tone = "error" | "warning" | "success" | "info";

const TONES: Record<Tone, { box: string; icon: typeof Info; iconClass: string }> = {
  error: { box: "border-destructive/40 bg-destructive/5", icon: XOctagon, iconClass: "text-destructive" },
  warning: { box: "border-warning/50 bg-warning/10", icon: AlertTriangle, iconClass: "text-warning" },
  success: { box: "border-success/40 bg-success/5", icon: CheckCircle2, iconClass: "text-success" },
  info: { box: "border-border bg-card", icon: Info, iconClass: "text-muted-foreground" },
};

export function StatePanel({
  tone,
  title,
  children,
  actions,
  testId,
  level = 1,
}: {
  tone: Tone;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  testId?: string;
  level?: 1 | 2;
}) {
  const { box, icon: Icon, iconClass } = TONES[tone];
  const Heading = level === 1 ? "h1" : "h2";
  return (
    <section className="space-y-4" data-testid={testId} data-tone={tone}>
      <div
        role={tone === "error" ? "alert" : tone === "success" ? "status" : undefined}
        className={cn("space-y-2 rounded-xl border p-4", box)}
      >
        <Heading
          id={STATE_HEADING_ID}
          tabIndex={-1}
          className="flex items-start gap-2 font-display text-xl font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <Icon className={cn("mt-1 size-5 shrink-0", iconClass)} aria-hidden="true" />
          <span className="min-w-0">{title}</span>
        </Heading>
        {children && <div className="space-y-2 text-sm">{children}</div>}
      </div>
      {actions && <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">{actions}</div>}
    </section>
  );
}

/** The way back to the fund (a full page load to another origin). */
export function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <a href={href} className={cn(buttonVariants({ variant: "outline", size: "lg" }), "w-full sm:w-auto")} data-testid="signing-back">
      {label}
    </a>
  );
}
