import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAccessGrants,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { heartbeatService } from "../services/heartbeat.js";
import { withPluginInteractionOrigin } from "../services/plugin-interaction-context.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres plugin agent issue privacy tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function createEventBusStub() {
  return {
    forPlugin() {
      return { emit: async () => {}, subscribe: () => {} };
    },
  } as any;
}

function issuePrefix(id: string) {
  return `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

// A plugin acting for an agent sees the private issues that agent can see:
// the invoking agent inside an agent invocation, or an explicit actingAgentId
// for background work. Without either it remains a non-member principal.
describeEmbeddedPostgres("plugin issue privacy for agent-acting plugins", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousMode: string | undefined;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-agent-privacy-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(() => {
    previousMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  });

  afterEach(async () => {
    // Every test seeds its own company, so rows are left in place (wakeups
    // start real runs whose runtime rows reference the agents); only wait for
    // those runs so they do not outlive the test.
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    if (previousMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousMode;
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const commentsOn = (issueId: string) =>
    db.select().from(issueComments).where(eq(issueComments.issueId, issueId));

  async function insertAgent(companyId: string, name: string, status = "idle") {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name,
      role: "engineer",
      status,
      adapterType: "process",
      adapterConfig: { command: "true" },
      runtimeConfig: {},
      permissions: {},
    });
    return id;
  }

  async function seed() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: issuePrefix(companyId),
      requireBoardApprovalForNewAgents: false,
    });
    const assigneeId = await insertAgent(companyId, "Developer");
    const otherAgentId = await insertAgent(companyId, "Outsider");
    const terminatedAgentId = await insertAgent(companyId, "Retired", "terminated");
    // The board user who owns the private chat the task inherited privacy from.
    const ownerUserId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: ownerUserId, status: "active", membershipRole: "owner",
    });
    const privateIssueId = randomUUID();
    const openIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: privateIssueId,
        companyId,
        title: "Private onboarding follow-up",
        status: "todo",
        priority: "medium",
        visibility: "private",
        assigneeAgentId: assigneeId,
        responsibleUserId: ownerUserId,
      },
      { id: openIssueId, companyId, title: "Public work", status: "todo", priority: "medium", visibility: "open" },
    ]);
    const services = buildHostServices(db, "plugin-record-id", "mzaferyahsi.orca", createEventBusStub());
    return { companyId, ownerUserId, assigneeId, otherAgentId, terminatedAgentId, privateIssueId, openIssueId, services };
  }

  const asInvocation = <T>(companyId: string, agentId: string, fn: () => Promise<T>) =>
    withPluginInteractionOrigin({ companyId, agentId, runId: null }, fn);

  describe("inside an agent invocation", () => {
    it("lets the invoking agent's plugin call read, comment on and wake its private issue", async () => {
      const { companyId, assigneeId, privateIssueId, services } = await seed();

      const issue = await asInvocation(companyId, assigneeId, () =>
        services.issues.get({ issueId: privateIssueId, companyId }));
      expect(issue).toMatchObject({ id: privateIssueId });

      const listed = await asInvocation(companyId, assigneeId, () => services.issues.list({ companyId }));
      expect(listed.map((row) => row.id)).toContain(privateIssueId);

      const comment = await asInvocation(companyId, assigneeId, () =>
        services.issues.createComment({ issueId: privateIssueId, companyId, body: "Orca worker launched" }));
      expect(comment).toMatchObject({ issueId: privateIssueId, body: "Orca worker launched" });

      const comments = await asInvocation(companyId, assigneeId, () =>
        services.issues.listComments({ issueId: privateIssueId, companyId }));
      expect(comments.map((row) => row.id)).toContain(comment.id);

      const wake = await asInvocation(companyId, assigneeId, () =>
        services.issues.requestWakeup({ issueId: privateIssueId, companyId }));
      expect(wake.queued).toBe(true);
    });

    it("does not let another agent's plugin call see or write to the private issue", async () => {
      const { companyId, otherAgentId, privateIssueId, openIssueId, services } = await seed();

      await expect(asInvocation(companyId, otherAgentId, () =>
        services.issues.get({ issueId: privateIssueId, companyId }))).resolves.toBeNull();
      const listed = await asInvocation(companyId, otherAgentId, () => services.issues.list({ companyId }));
      expect(listed.map((row) => row.id)).not.toContain(privateIssueId);
      expect(listed.map((row) => row.id)).toContain(openIssueId);
      await expect(asInvocation(companyId, otherAgentId, () =>
        services.issues.createComment({ issueId: privateIssueId, companyId, body: "leak" }))).rejects.toThrow("Issue not found");
      await expect(asInvocation(companyId, otherAgentId, () =>
        services.issues.requestWakeup({ issueId: privateIssueId, companyId }))).rejects.toThrow("Issue not found");
      await expect(asInvocation(companyId, otherAgentId, () =>
        services.issues.listComments({ issueId: privateIssueId, companyId }))).resolves.toEqual([]);
      expect(await commentsOn(privateIssueId)).toEqual([]);
    });

    it("narrows the invoking agent by its run's responsible user, like the agent's own run token", async () => {
      const { companyId, ownerUserId, assigneeId, privateIssueId, services } = await seed();
      const ownerRunId = randomUUID();
      const strangerRunId = randomUUID();
      await db.insert(heartbeatRuns).values([
        { id: ownerRunId, companyId, agentId: assigneeId, status: "succeeded", responsibleUserId: ownerUserId },
        { id: strangerRunId, companyId, agentId: assigneeId, status: "succeeded", responsibleUserId: "user-not-a-member" },
      ]);
      await expect(withPluginInteractionOrigin({ companyId, agentId: assigneeId, runId: ownerRunId }, () =>
        services.issues.get({ issueId: privateIssueId, companyId }))).resolves.toMatchObject({ id: privateIssueId });
      await expect(withPluginInteractionOrigin({ companyId, agentId: assigneeId, runId: strangerRunId }, () =>
        services.issues.get({ issueId: privateIssueId, companyId }))).resolves.toBeNull();
    });

    it("uses the invoking agent's own visibility, not only its assigned issues", async () => {
      const { companyId, otherAgentId, privateIssueId, openIssueId, services } = await seed();
      await db.insert(issueAccessGrants).values({
        issueId: privateIssueId, subjectType: "agent", subjectId: otherAgentId, source: "explicit",
      });
      await expect(asInvocation(companyId, otherAgentId, () =>
        services.issues.get({ issueId: privateIssueId, companyId }))).resolves.toMatchObject({ id: privateIssueId });
      const listed = await asInvocation(companyId, otherAgentId, () => services.issues.list({ companyId }));
      expect(listed.map((row) => row.id)).toEqual(expect.arrayContaining([privateIssueId, openIssueId]));
    });

    it("refuses an actingAgentId that differs from the invoking agent", async () => {
      const { companyId, assigneeId, otherAgentId, privateIssueId, services } = await seed();
      await expect(asInvocation(companyId, otherAgentId, () =>
        services.issues.get({ issueId: privateIssueId, companyId, actingAgentId: assigneeId })))
        .rejects.toThrow("actingAgentId must match the agent of the current invocation");
    });
  });

  describe("background work (no invocation)", () => {
    it("keeps the non-member scope without actingAgentId", async () => {
      const { companyId, privateIssueId, openIssueId, services } = await seed();
      await expect(services.issues.get({ issueId: privateIssueId, companyId })).resolves.toBeNull();
      const listed = await services.issues.list({ companyId });
      expect(listed.map((row) => row.id)).not.toContain(privateIssueId);
      expect(listed.map((row) => row.id)).toContain(openIssueId);
      await expect(services.issues.listComments({ issueId: privateIssueId, companyId })).resolves.toEqual([]);
    });

    it("reads, comments on and wakes the private issue with the assignee as actingAgentId", async () => {
      const { companyId, assigneeId, privateIssueId, services } = await seed();
      const actingAgentId = assigneeId;

      await expect(services.issues.get({ issueId: privateIssueId, companyId, actingAgentId }))
        .resolves.toMatchObject({ id: privateIssueId });

      const comment = await services.issues.createComment({
        issueId: privateIssueId, companyId, body: "Orca worker finished", actingAgentId,
      });
      expect(comment).toMatchObject({ issueId: privateIssueId });
      const [stored] = await commentsOn(privateIssueId);
      expect(stored).toMatchObject({ issueId: privateIssueId, body: "Orca worker finished" });

      const wake = await services.issues.requestWakeup({ issueId: privateIssueId, companyId, actingAgentId });
      expect(wake.queued).toBe(true);
    });

    it("limits issues.list with actingAgentId to issues assigned to that agent", async () => {
      const { companyId, assigneeId, otherAgentId, privateIssueId, openIssueId, services } = await seed();
      const otherOpenId = randomUUID();
      await db.insert(issues).values({
        id: otherOpenId, companyId, title: "Someone else's work", status: "todo", priority: "medium",
        visibility: "open", assigneeAgentId: otherAgentId,
      });
      const listed = await services.issues.list({ companyId, actingAgentId: assigneeId });
      expect(listed.map((row) => row.id)).toEqual([privateIssueId]);
      expect(listed.map((row) => row.id)).not.toContain(openIssueId);
      const others = await services.issues.list({ companyId, actingAgentId: otherAgentId });
      expect(others.map((row) => row.id)).toEqual([otherOpenId]);
    });

    it("refuses a non-assignee actingAgentId even when that agent can read the issue", async () => {
      const { companyId, otherAgentId, privateIssueId, openIssueId, services } = await seed();
      // The other agent may read the private issue (explicit grant) and the open one, but is assigned neither.
      await db.insert(issueAccessGrants).values({
        issueId: privateIssueId, subjectType: "agent", subjectId: otherAgentId, source: "explicit",
      });
      const actingAgentId = otherAgentId;
      for (const issueId of [privateIssueId, openIssueId]) {
        await expect(services.issues.get({ issueId, companyId, actingAgentId })).resolves.toBeNull();
        await expect(services.issues.createComment({ issueId, companyId, body: "x", actingAgentId }))
          .rejects.toThrow("Issue not found");
        await expect(services.issues.requestWakeup({ issueId, companyId, actingAgentId }))
          .rejects.toThrow("Issue not found");
        expect(await commentsOn(issueId)).toEqual([]);
      }
      expect((await services.issues.list({ companyId, actingAgentId })).map((row) => row.id)).toEqual([]);
    });

    it("refuses an actingAgentId that cannot read the private issue", async () => {
      const { companyId, otherAgentId, privateIssueId, services } = await seed();
      const actingAgentId = otherAgentId;

      await expect(services.issues.get({ issueId: privateIssueId, companyId, actingAgentId })).resolves.toBeNull();
      const listed = await services.issues.list({ companyId, actingAgentId });
      expect(listed.map((row) => row.id)).not.toContain(privateIssueId);
      await expect(services.issues.createComment({
        issueId: privateIssueId, companyId, body: "leak", actingAgentId,
      })).rejects.toThrow("Issue not found");
      await expect(services.issues.requestWakeup({ issueId: privateIssueId, companyId, actingAgentId }))
        .rejects.toThrow("Issue not found");
      await expect(services.issues.requestWakeups({ issueIds: [privateIssueId], companyId, actingAgentId }))
        .rejects.toThrow("Issue not found");
      expect(await commentsOn(privateIssueId)).toEqual([]);
    });

    it("refuses a terminated, foreign or malformed actingAgentId", async () => {
      const { companyId, terminatedAgentId, privateIssueId, services } = await seed();
      const foreign = await seed();

      await expect(services.issues.get({ issueId: privateIssueId, companyId, actingAgentId: terminatedAgentId }))
        .rejects.toThrow("Acting agent not found or not active in this company");
      await expect(services.issues.get({ issueId: privateIssueId, companyId, actingAgentId: foreign.assigneeId }))
        .rejects.toThrow("Acting agent not found or not active in this company");
      await expect(services.issues.createComment({
        issueId: privateIssueId, companyId, body: "x", actingAgentId: "not-a-uuid",
      })).rejects.toThrow("Acting agent not found or not active in this company");
      await expect(services.issues.get({ issueId: privateIssueId, companyId, actingAgentId: "  " }))
        .rejects.toThrow("actingAgentId must be a non-empty agent id");
      expect(await commentsOn(privateIssueId)).toEqual([]);
    });

    it("keeps comments on open issues working without actingAgentId", async () => {
      const { companyId, openIssueId, services } = await seed();
      await expect(services.issues.createComment({ issueId: openIssueId, companyId, body: "status" }))
        .resolves.toMatchObject({ issueId: openIssueId });
    });
  });
});
