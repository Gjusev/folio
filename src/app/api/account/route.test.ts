import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { DELETE as deleteAccount } from "@/app/api/account/route";
import { GET as listProjects, POST as createProject } from "@/app/api/projects/route";
import { closeDb, db, schema } from "@/lib/db";
import { request, signUp } from "../../../../test/helpers";

afterAll(closeDb);

const remove = (cookie: string | undefined, password: string) =>
  deleteAccount(request("DELETE", "/api/account", { cookie, body: { password } }), undefined);
const users = (email: string) =>
  db().select().from(schema.users).where(eq(schema.users.email, email));

describe("DELETE /api/account", () => {
  it("needs a session", async () => {
    expect((await remove(undefined, "correct horse battery")).status).toBe(401);
  });

  it("keeps the account when the password is wrong", async () => {
    const { cookie, email } = await signUp();
    expect((await remove(cookie, "wrong")).status).toBe(403);
    expect(await users(email)).toHaveLength(1);
  });

  it("deletes the account and its projects, and nobody else's", async () => {
    const other = await signUp();
    const { cookie, email } = await signUp();
    const created = await createProject(
      request("POST", "/api/projects", { cookie, body: { name: "Gone soon" } }),
      undefined,
    );
    const { project } = await created.json();

    expect((await remove(cookie, "correct horse battery")).status).toBe(200);

    expect(await users(email)).toHaveLength(0);
    expect(
      await db().select().from(schema.projects).where(eq(schema.projects.id, project.id)),
    ).toHaveLength(0);
    const after = await listProjects(request("GET", "/api/projects", { cookie }), undefined);
    expect(after.status).toBe(401);
    expect(await users(other.email)).toHaveLength(1);
  });
});
