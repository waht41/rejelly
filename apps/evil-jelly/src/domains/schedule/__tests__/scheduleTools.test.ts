import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScheduleCreateTool, createScheduleManageTool } from "../agent/scheduleTools";
import { renderScheduledWakeupXml } from "../model";
import { createSessionScheduleRuntime } from "../runtime";

describe("schedule tools (pseudo-XML contract)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 6, 19, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns pseudo-XML envelopes for create, list, cancel, and errors", async () => {
    const runtime = createSessionScheduleRuntime({
      onFire: () => undefined,
    });
    const createTool = createScheduleCreateTool(runtime);
    const manageTool = createScheduleManageTool(runtime);

    const created = await createTool.handler({
      label: "Monitor download",
      prompt: "Read .evil-jelly/tmp/dl.log and report speed.",
      trigger: { kind: "cron", cron: "*/10 * * * *", maxRuns: 6 },
    });

    expect(created).toContain("<schedule_created ");
    expect(created).toContain('kind="cron"');
    expect(created).toContain('cron="*/10 * * * *"');
    expect(created).toContain('runs="0/6"');
    expect(created).toContain("Stop calling tools and end your turn");
    expect(created).toContain("</schedule_created>");

    const scheduleId = runtime.list()[0]!.id;

    const listed = await manageTool.handler({ action: "list", includeFinished: false });
    expect(listed).toContain("<schedule_list ");
    expect(listed).toContain(`id="${scheduleId}"`);
    expect(listed).toContain("Read .evil-jelly/tmp/dl.log and report speed.");
    expect(listed).toContain("</schedule_list>");

    const cancelled = await manageTool.handler({
      action: "cancel",
      scheduleId,
      reason: "Download complete",
    });
    expect(cancelled).toContain("<schedule_cancelled ");
    expect(cancelled).toContain('status="cancelled"');
    expect(cancelled).toContain("Download complete");

    const invalidCron = await createTool.handler({
      label: "Bad cron",
      prompt: "Test",
      trigger: { kind: "cron", cron: "* * * * * *", maxRuns: 3 },
    });
    expect(invalidCron).toContain('<schedule_error code="invalid_cron"');
    expect(invalidCron).toContain("5-field");

    runtime.dispose();
  });

  it("selects a collision-free boundary tag if prompt body contains </scheduled_wakeup>", () => {
    const xml = renderScheduledWakeupXml({
      kind: "scheduled_wakeup",
      scheduleId: "sch_1234abcd",
      label: "Edge case",
      triggerKind: "after",
      prompt: "Body with literal </scheduled_wakeup> inside",
      runNumber: 1,
      maxRuns: 1,
      final: true,
      firedAtIso: "2026-12-06T19:10:00+08:00",
    });

    expect(xml).toMatch(/^<scheduled_wakeup-[a-f0-9]{8} /);
    expect(xml).toContain("Body with literal </scheduled_wakeup> inside");
  });

  it("includes delivered_at, delayed_seconds, and coalesced_runs only when delayed or coalesced", () => {
    const firedAtMs = new Date(2026, 11, 7, 17, 37, 42).getTime();
    const immediateXml = renderScheduledWakeupXml(
      {
        kind: "scheduled_wakeup",
        scheduleId: "sch_1234abcd",
        label: "Immediate",
        triggerKind: "after",
        prompt: "Check",
        runNumber: 1,
        maxRuns: 1,
        final: true,
        firedAtIso: "2026-12-07T17:37:42+08:00",
        firedAtMs,
      },
      { deliveredAtMs: firedAtMs + 400 },
    );
    expect(immediateXml).not.toContain("delayed_seconds=");
    expect(immediateXml).not.toContain("delivered_at=");
    expect(immediateXml).not.toContain("coalesced_runs=");

    const delayedXml = renderScheduledWakeupXml(
      {
        kind: "scheduled_wakeup",
        scheduleId: "sch_1234abcd",
        label: "Queued",
        triggerKind: "cron",
        prompt: "Check",
        runNumber: 3,
        maxRuns: 5,
        final: false,
        firedAtIso: "2026-12-07T17:37:42+08:00",
        firedAtMs,
        coalescedCount: 2,
      },
      { deliveredAtMs: firedAtMs + 12_400 },
    );
    expect(delayedXml).toContain('delayed_seconds="12"');
    expect(delayedXml).toContain("delivered_at=");
    expect(delayedXml).toContain('coalesced_runs="2"');
  });
});
