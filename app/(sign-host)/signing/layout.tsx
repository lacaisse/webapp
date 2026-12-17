// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from "next/navigation";

import { getHostType } from "@/services/host/server";

// The signing host's pages (services/host/signing-paths.ts). proxy.ts
// reaches them only by rewriting the signing host's public paths, and 404s
// `/signing/*` everywhere else; this check is the second line.
// Placeholder: the pages and their layout come with the signing pages.
export default async function SigningLayout({ children }: { children: React.ReactNode }) {
  if ((await getHostType()) !== "sign") notFound();
  return <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-6 p-6">{children}</main>;
}
