import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, heartbeatRuns, toolInvocations, toolPolicies } from "@paperclipai/db";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createRunFixture, fakePluginDispatcher } from "./helpers/tool-gateway-service-harness.js";
import { grantLegacyPluginTools } from "./helpers/legacy-plugin-tools.js";

describe("probe: legacy plugin write after bookkeeping failure", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => { temp = await startEmbeddedPostgresTestDatabase("probe-legacy-"); db = createDb(temp.connectionString); }, 120_000);
  afterAll(async () => { await temp?.cleanup(); });

  it.each(["legacy", "normal"])("successor (retryOf) run via %s entry", async (entry) => {
    const { company, agent, issue, run } = await createRunFixture(db);
    await grantLegacyPluginTools(db, company.id, "fixture");
    const dispatcher = fakePluginDispatcher();
    dispatcher.listToolsForAgent = () => [{ name: "fixture:update_record", displayName: "Update record", description: "Update record",
      parametersSchema: { type: "object" }, pluginId: "fixture-plugin" }];
    const execute = vi.fn().mockResolvedValue({ pluginId: "fixture-plugin", toolName: "update_record", result: { data: { updated: true } } });
    dispatcher.executeTool = execute;
    await db.insert(toolPolicies).values({ companyId: company.id, name: "Allow", policyType: "allow", selectors: { toolName: "fixture:update_record" } });
    const gateway = createToolGatewayService(db, { pluginToolDispatcher: dispatcher, toolActionSigningSecret: "probe" });
    const call = async (runId: string) => {
      if (entry === "legacy") return gateway.executePluginTool({ actor: { type: "agent", companyId: company.id, agentId: agent.id, runId },
        tool: "fixture:update_record", parameters: { draft: false }, runContext: { companyId: company.id, agentId: agent.id, runId, projectId: "" } });
      const s = await gateway.createSession({ companyId: company.id, agentId: agent.id, runId, issueId: issue.id });
      return gateway.executeTool({ sessionToken: s.token, tool: "fixture:update_record", parameters: { draft: false } });
    };
    await db.execute(sql`create function fail_done() returns trigger language plpgsql as $$ begin raise exception 'bookkeeping unavailable'; end $$`);
    await db.execute(sql`create trigger fail_done before insert on activity_log for each row when (new.action = 'tool_gateway.call_completed') execute function fail_done()`);
    try { await expect(call(run.id)).rejects.toThrow(); } finally { await db.execute(sql`drop function fail_done() cascade`); }
    const [saved] = await db.select().from(toolInvocations).where(eq(toolInvocations.companyId, company.id));
    console.log("SAVED", entry, saved.providerType, saved.status, saved.errorCode, saved.connectionId, saved.riskLevel, saved.issueId);
    const [source] = await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id)).returning();
    const [next] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id, scopeKind: "issue",
      invocationSource: "on_demand", status: "running", retryOfRunId: run.id, contextSnapshot: { issueId: issue.id },
      createdAt: new Date(source.createdAt.getTime() + 1000) }).returning();
    const outcome: any = await call(next.id).catch((e: any) => ({ error: e.reasonCode ?? e.message }));
    console.log("SUCCESSOR", entry, JSON.stringify(outcome), "plugin executions:", execute.mock.calls.length);
    expect(execute).toHaveBeenCalledTimes(1);
  }, 60_000);
});
