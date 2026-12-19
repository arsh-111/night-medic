import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { notifyMorningReport } from "../agents/reporter.ts";
import { MemoryLog } from "../test-support/fakes.ts";
import { discordMessage, postToDiscord, reportLink } from "./notify.ts";

const WEBHOOK = "https://discord.com/api/webhooks/123/fake-webhook-value";

describe("Discord notification", () => {
  it("links to the published report when REPORT_URL_BASE is set, else gives the path", () => {
    assert.equal(reportLink("D:\\nm\\runs\\morning-report-2026-12-19.md", "https://github.com/o/night-medic/blob/main/runs//"), "https://github.com/o/night-medic/blob/main/runs/morning-report-2026-12-19.md");
    assert.equal(reportLink("runs/morning-report-2026-12-19.md"), "runs/morning-report-2026-12-19.md");
    assert.equal(discordMessage("Good morning.", "x"), "Good morning.\nMorning report: x");
  });

  it("posts the content as JSON", async () => {
    const sent: { url: string; body: unknown }[] = [];
    await postToDiscord(WEBHOOK, "hello", async (url, init) => {
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    });
    assert.equal(sent[0]?.url, WEBHOOK);
    assert.equal((sent[0]?.body as { content: string }).content, "hello");
  });

  it("does nothing without a webhook, and logs a failure without the webhook URL", async () => {
    const log = new MemoryLog();
    assert.equal(await notifyMorningReport({ path: "r.md", topLine: "t" }, { log }), false);
    const posted = await notifyMorningReport({ path: "r.md", topLine: "t" }, { webhookUrl: WEBHOOK, log, fetchImpl: async () => new Response("no", { status: 401 }) });
    assert.equal(posted, false);
    const failure = log.events.find((event) => event.event === "notify_error");
    assert.match(failure?.detail ?? "", /HTTP 401/);
    assert.doesNotMatch(JSON.stringify(log.events), /fake-webhook-value/);
  });
});
