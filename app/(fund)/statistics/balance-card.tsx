// SPDX-License-Identifier: AGPL-3.0-or-later
import { getFormatter, getTranslations } from "next-intl/server";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableEmpty,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  NO_TIER,
  type BalanceCell,
  type BalanceRow,
} from "@/services/statistics/balance";
import { getBalanceTable } from "@/services/statistics/balance-data";

// Contributions received minus allocations distributed, per month and year and
// per allocation amount (definitions in services/statistics/balance.ts). The
// table is wide by nature: its wrapper scrolls sideways and the first column
// stays in view.

const STICKY = "sticky left-0 z-10 bg-card";
// Starts a new block of columns.
const BLOCK = "border-l border-border/60";
const NUMBER = "text-right whitespace-nowrap tabular-nums";
// Long column titles wrap instead of stretching the table.
const LONG_HEAD = "h-auto min-w-36 py-2 text-right";

export async function BalanceCard({
  fundId,
  fromIso,
  toIso,
}: {
  fundId: string;
  fromIso: string | null;
  toIso: string | null;
}) {
  const [t, format, table] = await Promise.all([
    getTranslations("fund.statistics.balance"),
    getFormatter(),
    getBalanceTable(fundId, fromIso, toIso),
  ]);

  const eur = (cents: number) =>
    format.number(cents / 100, { style: "currency", currency: "EUR" });
  // Allocation amounts are mostly whole euros: "75 €", not "75,00 €".
  const amountLabel = (cents: number | null) =>
    cents === null
      ? t("noTier")
      : format.number(cents / 100, {
          style: "currency",
          currency: "EUR",
          minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
        });

  const rowLabel = (row: BalanceRow) => {
    if (row.kind === "total") return t("total");
    if (row.kind === "year") return t("yearTotal", { year: row.key });
    const [y, m] = row.key.split("-").map(Number);
    return format.dateTime(new Date(Date.UTC(y, m - 1, 1)), {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
  };

  // Over a single year the grand total would repeat the year's subtotal.
  const oneYear = table.rows.filter((r) => r.kind === "year").length === 1;
  const rows = table.rows.filter((r) => !(r.kind === "total" && oneYear));

  const groupByKey = new Map(table.groups.map((g) => [g.key, g]));
  const tierName = new Map(table.tiers.map((tier) => [tier.id, tier.name]));

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      {/* The page's main column grows with its content: without containment the
          table's full width would stretch the page instead of scrolling. */}
      <CardContent className="space-y-4 pb-4">
        <div className="space-y-2 contain-inline-size">
          <Table>
            <TableHeader>
              {rows.length > 0 && (
                <TableRow>
                  <TableHead className={STICKY} />
                  {table.groups.map((g) => (
                    <TableHead
                      key={g.key}
                      colSpan={3}
                      scope="colgroup"
                      className={cn(BLOCK, "text-center whitespace-nowrap")}
                    >
                      {amountLabel(g.amountCents)}
                    </TableHead>
                  ))}
                  <TableHead
                    colSpan={4}
                    scope="colgroup"
                    className={cn(BLOCK, "text-center")}
                  >
                    {t("columns.others")}
                  </TableHead>
                  <TableHead
                    colSpan={2}
                    scope="colgroup"
                    className={cn(BLOCK, "text-center")}
                  >
                    {t("columns.global")}
                  </TableHead>
                </TableRow>
              )}
              <TableRow>
                <TableHead className={STICKY}>{t("columns.month")}</TableHead>
                {table.groups.map((g) => (
                  <CellHeads
                    key={g.key}
                    labels={[
                      t("columns.contributions"),
                      t("columns.allocations"),
                      t("columns.balance"),
                    ]}
                  />
                ))}
                <TableHead className={cn(BLOCK, "text-right")}>
                  {t("columns.topUps")}
                </TableHead>
                <TableHead className="text-right">
                  {t("columns.rewards")}
                </TableHead>
                <TableHead className={LONG_HEAD}>
                  {t("columns.manual")}
                </TableHead>
                <TableHead className={LONG_HEAD}>
                  {t("columns.unmatched")}
                </TableHead>
                <TableHead className={cn(BLOCK, LONG_HEAD)}>
                  {t("columns.globalExcl")}
                </TableHead>
                <TableHead className={LONG_HEAD}>
                  {t("columns.globalIncl")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableEmpty colSpan={7}>{t("empty")}</TableEmpty>
              ) : (
                rows.map((row) => {
                  // Subtotal rows are bold throughout already.
                  const strong = row.kind === "month" && "font-medium";
                  return (
                    <TableRow
                      key={row.key}
                      className={
                        row.kind === "month" ? undefined : "font-semibold"
                      }
                    >
                      <TableHead
                        scope="row"
                        className={cn(
                          STICKY,
                          "text-sm tracking-normal whitespace-nowrap text-foreground normal-case",
                          row.kind !== "month" && "font-semibold",
                        )}
                      >
                        {rowLabel(row)}
                      </TableHead>
                      {table.groups.map((g) => (
                        <AmountCells
                          key={g.key}
                          cell={row.groups[g.key]}
                          eur={eur}
                          strong={strong}
                        />
                      ))}
                      <TableCell className={cn(BLOCK, NUMBER)}>
                        {eur(row.topUpsCents)}
                      </TableCell>
                      <TableCell className={NUMBER}>
                        {eur(row.rewardsCents)}
                      </TableCell>
                      <TableCell className={NUMBER}>
                        {eur(row.manualCents)}
                      </TableCell>
                      <TableCell className={NUMBER}>
                        {eur(row.unmatchedCents)}
                      </TableCell>
                      <TableCell className={cn(BLOCK, NUMBER, strong)}>
                        {eur(row.globalExclCents)}
                      </TableCell>
                      <TableCell className={cn(NUMBER, strong)}>
                        {eur(row.globalInclCents)}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
          {rows.length > 0 && (
            <p className="text-xs text-muted-foreground">{t("hint")}</p>
          )}
        </div>

        {table.details.length > 0 && (
          <div className="space-y-2 contain-inline-size">
            <h3 className="text-sm font-medium">{t("detail.title")}</h3>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("detail.amount")}</TableHead>
                  <TableHead>{t("detail.tier")}</TableHead>
                  <TableHead className="text-right">
                    {t("columns.contributions")}
                  </TableHead>
                  <TableHead className="text-right">
                    {t("columns.allocations")}
                  </TableHead>
                  <TableHead className="text-right">
                    {t("columns.balance")}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {table.details.map((d) => {
                  const amount =
                    groupByKey.get(d.groupKey)?.amountCents ?? null;
                  return (
                    <TableRow key={`${d.groupKey}:${d.tierId}`}>
                      <TableCell className="whitespace-nowrap tabular-nums">
                        {amount === null ? "—" : amountLabel(amount)}
                      </TableCell>
                      <TableCell className="font-medium">
                        {d.tierId === NO_TIER
                          ? t("noTier")
                          : tierName.get(d.tierId)}
                      </TableCell>
                      <TableCell className={NUMBER}>
                        {eur(d.cell.contributionsCents)}
                      </TableCell>
                      <TableCell className={NUMBER}>
                        {eur(d.cell.allocationsCents)}
                      </TableCell>
                      <TableCell className={cn(NUMBER, "font-medium")}>
                        {eur(d.cell.balanceCents)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CellHeads({ labels }: { labels: [string, string, string] }) {
  return labels.map((label, i) => (
    <TableHead key={label} className={cn("text-right", i === 0 && BLOCK)}>
      {label}
    </TableHead>
  ));
}

function AmountCells({
  cell,
  eur,
  strong,
}: {
  cell: BalanceCell | undefined;
  eur: (cents: number) => string;
  strong: string | false;
}) {
  return (
    <>
      <TableCell className={cn(BLOCK, NUMBER)}>
        {eur(cell?.contributionsCents ?? 0)}
      </TableCell>
      <TableCell className={NUMBER}>
        {eur(cell?.allocationsCents ?? 0)}
      </TableCell>
      <TableCell className={cn(NUMBER, strong)}>
        {eur(cell?.balanceCents ?? 0)}
      </TableCell>
    </>
  );
}
