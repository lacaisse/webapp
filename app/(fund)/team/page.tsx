// SPDX-License-Identifier: AGPL-3.0-or-later
import { Suspense } from "react";
import { getFormatter, getTranslations } from "next-intl/server";

import { TableSkeleton } from "@/components/table-skeleton";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableEmpty,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { requireFundRole } from "@/services/auth/dal";
import { userHasPasskey } from "@/services/auth/passkeys";
import { prisma } from "@/services/db/prisma";
import type { InvitableRole } from "@/services/fund-team/schema";
import { InviteMemberDialog } from "./invite-member-dialog";
import { InviteRowActions } from "./invite-row-actions";
import { MemberRowActions } from "./member-row-actions";

// Synchronous shell: header (with its role-aware invite dialog) and the
// staff/invite tables each stream behind their own <Suspense>.
export default function TeamPage() {
  return (
    <>
      <Suspense fallback={<TeamHeaderSkeleton />}>
        <TeamHeader />
      </Suspense>
      <Suspense fallback={<TeamTablesSkeleton />}>
        <TeamTables />
      </Suspense>
    </>
  );
}

async function TeamHeader() {
  const t = await getTranslations("fund.team");
  const { user, membership } = await requireFundRole("ADMIN");
  const hasPasskey = await userHasPasskey(user.id);
  const grantableRoles: InvitableRole[] =
    membership.role === "OWNER"
      ? ["OWNER", "ADMIN", "OPERATOR"]
      : ["ADMIN", "OPERATOR"];

  return (
    <header className="flex items-end justify-between gap-4">
      <div className="space-y-1">
        <h1 className="font-heading text-2xl font-medium">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("description")}</p>
      </div>
      <InviteMemberDialog
        triggerLabel={t("invite")}
        grantableRoles={grantableRoles}
        hasPasskey={hasPasskey}
      />
    </header>
  );
}

async function TeamTables() {
  const t = await getTranslations("fund.team");
  const tTeam = await getTranslations("team");
  const roleLabel = await getTranslations("team.roles");
  const format = await getFormatter();
  // The (fund) layout already requires ADMIN; we re-resolve here to read the
  // actor's own role, which drives what they're allowed to grant.
  const { fund, user, membership } = await requireFundRole("ADMIN");

  const [hasPasskey, staff, invites] = await Promise.all([
    userHasPasskey(user.id),
    prisma.fundMember.findMany({
      where: { fundId: fund.id },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        role: true,
        createdAt: true,
        user: { select: { id: true, email: true, name: true } },
      },
    }),
    prisma.fundInvite.findMany({
      where: { fundId: fund.id, acceptedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        email: true,
        role: true,
        expiresAt: true,
        invitedBy: { select: { name: true, email: true } },
      },
    }),
  ]);

  const grantableRoles: InvitableRole[] =
    membership.role === "OWNER"
      ? ["OWNER", "ADMIN", "OPERATOR"]
      : ["ADMIN", "OPERATOR"];
  const ownerCount = staff.filter((s) => s.role === "OWNER").length;

  return (
    <>
      <section className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">
          {t("staffHeading")}
        </h2>
        <p className="text-sm text-muted-foreground">
          {tTeam("adminRoleHint")}
        </p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("columns.name")}</TableHead>
              <TableHead>{t("columns.email")}</TableHead>
              <TableHead>{t("columns.role")}</TableHead>
              <TableHead>{t("columns.joined")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {staff.map((s) => {
              const isOwnerTarget = s.role === "OWNER";
              // ADMIN actors can't touch an OWNER row at all.
              const canModify = !(isOwnerTarget && membership.role !== "OWNER");
              // Never remove (or demote) the last OWNER.
              const canRemove =
                canModify && !(isOwnerTarget && ownerCount <= 1);
              const name = s.user.name?.trim() || s.user.email;
              return (
                <TableRow key={s.id}>
                  <TableCell className="font-medium">
                    {name}
                    {s.user.id === user.id && (
                      <span className="ml-2 text-xs text-muted-foreground">
                        {t("you")}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-sm">{s.user.email}</TableCell>
                  <TableCell>
                    <RoleBadge role={s.role} label={roleLabel(s.role)} />
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {format.dateTime(s.createdAt, { dateStyle: "medium" })}
                  </TableCell>
                  <TableCell className="text-right">
                    <MemberRowActions
                      membershipId={s.id}
                      memberName={name}
                      currentRole={s.role}
                      grantableRoles={grantableRoles}
                      canModify={canModify}
                      canRemove={canRemove}
                      hasPasskey={hasPasskey}
                    />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">
          {t("pendingHeading")}
        </h2>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("columns.email")}</TableHead>
              <TableHead>{t("columns.role")}</TableHead>
              <TableHead>{t("columns.invitedBy")}</TableHead>
              <TableHead>{t("columns.expires")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {invites.length === 0 ? (
              <TableEmpty colSpan={5}>{t("noPending")}</TableEmpty>
            ) : (
              invites.map((inv) => (
                <TableRow key={inv.id}>
                  <TableCell className="font-medium">{inv.email}</TableCell>
                  <TableCell>
                    <RoleBadge role={inv.role} label={roleLabel(inv.role)} />
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {inv.invitedBy?.name?.trim() ||
                      inv.invitedBy?.email ||
                      "—"}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {format.dateTime(inv.expiresAt, { dateStyle: "medium" })}
                  </TableCell>
                  <TableCell className="text-right">
                    <InviteRowActions inviteId={inv.id} email={inv.email} />
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </section>
    </>
  );
}

function TeamHeaderSkeleton() {
  return (
    <header className="flex items-end justify-between gap-4">
      <div className="space-y-1">
        <Skeleton className="h-7 w-40" />
        <Skeleton className="h-4 w-72" />
      </div>
      <Skeleton className="h-9 w-28" />
    </header>
  );
}

function TeamTablesSkeleton() {
  return (
    <>
      <section className="space-y-3">
        <Skeleton className="h-4 w-32" />
        <TableSkeleton columns={5} rows={3} />
      </section>
      <section className="space-y-3">
        <Skeleton className="h-4 w-32" />
        <TableSkeleton columns={5} rows={2} />
      </section>
    </>
  );
}

function RoleBadge({ role, label }: { role: string; label: string }) {
  const variant: "default" | "success" | "warning" =
    role === "OWNER" ? "success" : role === "ADMIN" ? "default" : "warning";
  return <Badge variant={variant}>{label}</Badge>;
}
