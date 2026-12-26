import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueRelations,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentBlockingQuestionState } from "../services/blocked-question-answer.js";
import { heartbeatService } from "../services/heartbeat.js";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Wrote the brief with the answer.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// An agent that raises a question and then blocks its task through an ordinary
// status update leaves no status decision behind. Its answer must still reach it.
describeEmbeddedPostgres("an answer to the agent's own question on a task it blocked without a recorded decision", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const userId = "blocked-question-user";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-blocked-question-unrecorded-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({ id: userId, name: "Board", email: "board@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
  }, 30_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Question fixture",
      issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", role: "engineer", status: "active",
      adapterType: "process", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Write the brief", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: userId });
    const askingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: askingRunId, companyId, agentId, status: "succeeded",
      runtimeMode: "native", nativeIssueId: issueId, invocationSource: "assignment", triggerDetail: "system",
      contextSnapshot: { issueId }, finishedAt: new Date() });
    const [question] = await db.insert(issueThreadInteractions).values({ companyId, issueId,
      createdByAgentId: agentId, sourceRunId: askingRunId, kind: "ask_user_questions", status: "pending",
      continuationPolicy: "wake_assignee", title: "Pick a codename",
      payload: { version: 1, questions: [{ id: "codename", prompt: "Which codename?", selectionMode: "single",
        options: [{ id: "alpha", label: "ALPHA" }, { id: "bravo", label: "BRAVO" }] }] },
    }).returning();
    return { companyId, agentId, issueId, question: question! };
  }

  async function blockWithoutDecision(input: { agentId: string; issueId: string; blockedAt?: Date }) {
    await db.update(issues).set({ status: "blocked", blockedTransitionAt: input.blockedAt ?? new Date(),
      unblockDescriptor: { owner: { agentId: input.agentId }, action: "Read the answer and continue." } })
      .where(eq(issues.id, input.issueId));
  }

  async function answer(question: typeof issueThreadInteractions.$inferSelect) {
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedByUserId: userId, resolvedAt: new Date(),
      result: { version: 1, answers: [{ questionId: "codename", optionIds: ["bravo"] }] } })
      .where(eq(issueThreadInteractions.id, question.id));
  }

  async function deliverAnswer(input: { agentId: string; issueId: string; questionId: string; kind?: string; status?: string }) {
    const context = { issueId: input.issueId, mutation: "interaction", interactionId: input.questionId,
      interactionKind: input.kind ?? "ask_user_questions", interactionStatus: input.status ?? "answered",
      interactionResolvedAt: new Date().toISOString(), wakeReason: "issue_commented" };
    const run = await heartbeat.wakeup(input.agentId, { source: "automation", triggerDetail: "system",
      reason: "issue_commented", payload: context, contextSnapshot: context,
      requestedByActorType: "user", requestedByActorId: userId });
    await heartbeat.drainActiveRunExecutions();
    return run ? (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]! : null;
  }

  it("delivers the answer when the agent blocked the task on its own question without a recorded decision", async () => {
    mockAdapterExecute.mockClear();
    const { agentId, issueId, question } = await seed();
    await blockWithoutDecision({ agentId, issueId });
    await answer(question);
    const run = await deliverAnswer({ agentId, issueId, questionId: question.id });
    expect({ status: run?.status, errorCode: run?.errorCode ?? null, error: run?.error ?? null }).toEqual({ status: "succeeded", errorCode: null, error: null });
    expect(mockAdapterExecute).toHaveBeenCalled();
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0])
      .toMatchObject({ status: "in_progress", unblockDescriptor: null, blockedTransitionAt: null });
  }, 60_000);

  it("keeps cancelling the answer when the task was blocked again after the answer", async () => {
    mockAdapterExecute.mockClear();
    const { agentId, issueId, question } = await seed();
    await answer(question);
    await blockWithoutDecision({ agentId, issueId, blockedAt: new Date(Date.now() + 60_000) });
    const run = await deliverAnswer({ agentId, issueId, questionId: question.id });
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 60_000);

  it("keeps cancelling the answer when the agent resolved its own question", async () => {
    mockAdapterExecute.mockClear();
    const { agentId, issueId, question } = await seed();
    await blockWithoutDecision({ agentId, issueId });
    await db.update(issueThreadInteractions).set({ status: "answered", resolvedByAgentId: agentId, resolvedAt: new Date(),
      result: { version: 1, answers: [{ questionId: "codename", optionIds: ["bravo"] }] } })
      .where(eq(issueThreadInteractions.id, question.id));
    const run = await deliverAnswer({ agentId, issueId, questionId: question.id });
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 60_000);

  it("keeps cancelling the answer for a blocked task whose question belongs to another agent", async () => {
    mockAdapterExecute.mockClear();
    const { agentId, issueId, question, companyId } = await seed();
    const otherId = randomUUID();
    await db.insert(agents).values({ id: otherId, companyId, name: "Other", role: "engineer", status: "active",
      adapterType: "process", adapterConfig: {}, permissions: {}, runtimeConfig: {} });
    await db.update(issueThreadInteractions).set({ createdByAgentId: otherId }).where(eq(issueThreadInteractions.id, question.id));
    await blockWithoutDecision({ agentId, issueId });
    await answer(question);
    const run = await deliverAnswer({ agentId, issueId, questionId: question.id });
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
  }, 60_000);

  it("does not claim a blocked task for checkout while it still has an unresolved blocker", async () => {
    const { agentId, issueId, question, companyId } = await seed();
    const context = { mutation: "interaction", interactionId: question.id, interactionStatus: "answered" };
    await blockWithoutDecision({ agentId, issueId });
    await answer(question);
    expect(await agentBlockingQuestionState(db, { companyId, issueId, agentId, context })).toMatchObject({ lastStatusDecisionId: null });
    const blockerId = randomUUID();
    await db.insert(issues).values({ id: blockerId, companyId, title: "Upstream work", status: "todo" });
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" } as never);
    expect(await agentBlockingQuestionState(db, { companyId, issueId, agentId, context })).toBeNull();
  }, 60_000);

  it("leaves a task with an unresolved blocker blocked and does not fail the run", async () => {
    mockAdapterExecute.mockClear();
    const { agentId, issueId, question, companyId } = await seed();
    const blockerId = randomUUID();
    await db.insert(issues).values({ id: blockerId, companyId, title: "Upstream work", status: "todo" });
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" } as never);
    await blockWithoutDecision({ agentId, issueId });
    await answer(question);
    const run = await deliverAnswer({ agentId, issueId, questionId: question.id });
    expect(run?.status).not.toBe("failed");
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]).toMatchObject({ status: "blocked" });
  }, 60_000);

  it("delivers an accepted confirmation when the agent blocked the task on it without a recorded decision", async () => {
    mockAdapterExecute.mockClear();
    const { agentId, issueId, companyId } = await seed();
    const [confirmation] = await db.insert(issueThreadInteractions).values({ companyId, issueId,
      createdByAgentId: agentId, kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee",
      title: "Proceed?", payload: { version: 1, prompt: "Proceed with the change?" } }).returning();
    await blockWithoutDecision({ agentId, issueId });
    await db.update(issueThreadInteractions).set({ status: "accepted", resolvedByUserId: userId, resolvedAt: new Date(),
      result: { version: 1, outcome: "accepted" } }).where(eq(issueThreadInteractions.id, confirmation!.id));
    const run = await deliverAnswer({ agentId, issueId, questionId: confirmation!.id, kind: "request_confirmation", status: "accepted" });
    expect({ status: run?.status, errorCode: run?.errorCode ?? null, error: run?.error ?? null }).toEqual({ status: "succeeded", errorCode: null, error: null });
    expect(mockAdapterExecute).toHaveBeenCalled();
  }, 60_000);
});
