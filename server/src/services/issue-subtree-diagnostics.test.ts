import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  companies,
  createDb,
  issueRelations,
  issues,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { issueSubtreeDiagnosticService } from "./issue-subtree-diagnostics.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres subtree diagnostic service tests on this host: ${
      embeddedPostgresSupport.supported ? "" : embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

type Db = ReturnType<typeof createDb>;
type CompanyRow = typeof companies.$inferSelect;
type IssueRow = typeof issues.$inferSelect;

async function seedCompany(db: Db, label = "Subtree Diagnostics Service") {
  const nonce = randomUUID().slice(0, 8);
  const [company] = await db.insert(companies).values({
    name: `${label} ${nonce}`,
    issuePrefix: `SDS${nonce.slice(0, 4).toUpperCase()}`,
    defaultResponsibleUserId: "board-user",
  }).returning();
  return company!;
}

async function seedProject(db: Db, companyId: string, name: string) {
  const [project] = await db.insert(projects).values({
    companyId,
    name,
    status: "in_progress",
  }).returning();
  return project!;
}

async function seedIssue(
  db: Db,
  input: {
    companyId: string;
    projectId?: string | null;
    title: string;
    status?: string;
    parentId?: string | null;
  },
) {
  const [issue] = await db.insert(issues).values({
    companyId: input.companyId,
    projectId: input.projectId ?? null,
    parentId: input.parentId ?? null,
    title: input.title,
    status: input.status ?? "todo",
    priority: "medium",
    responsibleUserId: "board-user",
  }).returning();
  return issue!;
}

async function blockIssue(db: Db, companyId: string, blockerIssueId: string, blockedIssueId: string) {
  await db.insert(issueRelations).values({
    companyId,
    issueId: blockerIssueId,
    relatedIssueId: blockedIssueId,
    type: "blocks",
  });
}

describeEmbeddedPostgres("issueSubtreeDiagnosticService", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-subtree-diagnostics-service-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(agentWakeupRequests);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("returns the root node, blocker rows, and the documented projection shape for a blocked subtree", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Blocked root",
      status: "blocked",
    });
    const child = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      parentId: root.id,
      title: "Unfinished child blocker",
      status: "in_progress",
    });
    await blockIssue(db, company.id, child.id, root.id);

    const svc = issueSubtreeDiagnosticService(db);
    const projection = await svc.getSubtreeDiagnostics(root.id);

    expect(projection.nodes).toHaveLength(2);
    expect(projection.nodes.map((node) => node.id).sort()).toEqual([child.id, root.id].sort());
    expect(projection.nodes.find((node) => node.id === root.id)?.depth).toBe(0);
    expect(projection.nodes.find((node) => node.id === child.id)?.depth).toBe(1);

    expect(projection.truncatedNodes).toBe(false);
    expect(projection.truncatedDepth).toBe(false);
    expect(projection.truncatedBlockerIssueIds.size).toBe(0);
    expect(projection.truncatedWakeIssueIds.size).toBe(0);
    expect(projection.truncatedActivityIssueIds.size).toBe(0);

    expect(projection.blockersByIssueId.get(root.id)?.length).toBe(1);
    expect(projection.blockersByIssueId.get(root.id)?.[0]).toMatchObject({
      id: child.id,
      status: "in_progress",
      blockedIssueId: root.id,
    });
    expect(projection.blockersByIssueId.get(child.id)?.length ?? 0).toBe(0);

    expect(projection.readinessByIssueId.has(root.id)).toBe(true);
    expect(projection.wakeRequestsByIssueId.get(root.id)?.length ?? 0).toBe(0);
    expect(projection.wakeRequestsByIssueId.get(child.id)?.length ?? 0).toBe(0);
    expect(projection.activityRecordsByIssueId.get(root.id)?.length ?? 0).toBe(0);

    expect(projection.caps).toEqual({
      maxDepth: 8,
      maxNodes: 100,
      maxBlockersPerNode: 20,
      maxWakeRequestsPerNode: 5,
      maxActivityRecordsPerNode: 5,
      lookbackDays: 14,
    });
  });

  it("returns just the root node for a quiet singleton subtree", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Solo");
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Quiet root",
      status: "todo",
    });

    const svc = issueSubtreeDiagnosticService(db);
    const projection = await svc.getSubtreeDiagnostics(root.id);

    expect(projection.nodes).toHaveLength(1);
    expect(projection.nodes[0]).toMatchObject({
      id: root.id,
      title: "Quiet root",
      status: "todo",
      depth: 0,
      parentId: null,
    });
    expect(projection.truncatedNodes).toBe(false);
    expect(projection.truncatedDepth).toBe(false);
    expect(projection.blockersByIssueId.size).toBe(0);
    expect(projection.wakeRequestsByIssueId.size).toBe(0);
    expect(projection.activityRecordsByIssueId.size).toBe(0);
    expect(projection.truncatedBlockerIssueIds.size).toBe(0);
    expect(projection.truncatedWakeIssueIds.size).toBe(0);
    expect(projection.truncatedActivityIssueIds.size).toBe(0);
  });

  it("caps subtree nodes when maxNodes is exceeded and reports truncatedNodes + truncatedDepth", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Wide");
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Wide root",
      status: "todo",
    });
    const childRows = Array.from({ length: 12 }, (_, index) => ({
      companyId: company.id,
      projectId: project.id,
      parentId: root.id,
      title: `Child ${String(index).padStart(3, "0")}`,
      status: "todo",
      priority: "medium",
      responsibleUserId: "board-user",
    }));
    await db.insert(issues).values(childRows);

    const svc = issueSubtreeDiagnosticService(db);
    const projection = await svc.getSubtreeDiagnostics(root.id, { maxNodes: 5 });

    expect(projection.nodes).toHaveLength(5);
    expect(projection.truncatedNodes).toBe(true);
    expect(projection.truncatedDepth).toBe(true);
    expect(projection.caps.maxNodes).toBe(5);
  });

  it("throws notFound when the issue does not exist", async () => {
    const company = await seedCompany(db);
    const svc = issueSubtreeDiagnosticService(db);
    await expect(svc.getSubtreeDiagnostics(randomUUID())).rejects.toMatchObject({
      status: 404,
      message: "Issue not found",
    });
    await db.delete(companies).where(eq(companies.id, company.id));
  });
});
