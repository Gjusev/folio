import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { verifyPassword } from "@/lib/auth/password";
import { SESSION_COOKIE } from "@/lib/auth/session";
import { db, schema } from "@/lib/db";
import { enforceRateLimit, fail, parseJson, requireUser, route } from "@/lib/http";

const body = z.object({ password: z.string().min(1).max(200) });

/**
 * Deletes the signed-in account. Projects, library, keys, tokens and sessions
 * go with it through the foreign keys. The password is asked again, so an open
 * browser is not enough.
 */
export const DELETE = route(async (req) => {
  const user = await requireUser(req);
  const { password } = await parseJson(req, body);
  enforceRateLimit(`delete-account:${user.id}`, 5, 15 * 60_000);
  const [row] = await db()
    .select({ hash: schema.users.passwordHash })
    .from(schema.users)
    .where(eq(schema.users.id, user.id));
  if (!row || !(await verifyPassword(password, row.hash))) throw fail(403, "api.account.password");
  await db().delete(schema.users).where(eq(schema.users.id, user.id));
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(SESSION_COOKIE);
  return res;
});
