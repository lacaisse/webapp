// SPDX-License-Identifier: AGPL-3.0-or-later
import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/services/auth/better-auth";
import { sessionHostAllowed } from "@/services/auth/session-host";

// Mounts every Better Auth endpoint under /api/auth/* (sign-in, sign-up,
// sign-out, password reset, verification, passkey ceremonies, etc.). The
// path is the Better Auth default — clients (browser + plugin) assume it.
//
// A session cookie is only honoured on the host its session was issued for
// (services/auth/session-host.ts; the pages check the same in the DAL): a
// request presenting another host's session gets 401 before Better Auth
// sees it. Legacy sessions without a host are adopted here as in the DAL.

const handler = toNextJsHandler(auth);

async function foreignSession(request: Request): Promise<Response | null> {
  const cookie = request.headers.get("cookie");
  if (!cookie || !cookie.includes("session_token")) return null;
  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableRefresh: true },
  });
  if (!session) return null;
  if (await sessionHostAllowed(session.session, request.headers.get("host"))) return null;
  return Response.json(
    { code: "SESSION_HOST_MISMATCH", message: "This session belongs to another host." },
    { status: 401 },
  );
}

export async function GET(request: Request) {
  return (await foreignSession(request)) ?? handler.GET(request);
}

export async function POST(request: Request) {
  return (await foreignSession(request)) ?? handler.POST(request);
}
