import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledWakeupEvent } from "../../../shared/host/routerEvent";
import { ScheduleError } from "../model";
import { createSessionScheduleRuntime } from "../runtime";

describe("SessionScheduleRuntime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 6, 19, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires a one-shot 'after' timer once and transitions it to completed", () => {
    const fired: ScheduledWakeupEvent[] = [];
    const runtime = createSessionScheduleRuntime({
      onFire: (event) => fired.push(event),
    });

    const entry = runtime.create({
      label: "Check download",
      prompt: "Inspect .evil-jelly/tmp/download.log",
      trigger: { kind: "after", delaySeconds: 30 },
    });

    expect(entry.status).toBe("active");
    expect(runtime.activeCount()).toBe(1);

    vi.advanceTimersByTime(29_999);
    expect(fired).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      kind: "scheduled_wakeup",
      scheduleId: entry.id,
      label: "Check download",
      triggerKind: "after",
      runNumber: 1,
      maxRuns: 1,
      final: true,
    });
    expect(runtime.activeCount()).toBe(0);
    expect(runtime.list({ includeFinished: true })[0]?.status).toBe("completed");

    runtime.dispose();
  });

  it("fires a recurring cron up to maxRuns and stops automatically", () => {
    const fired: ScheduledWakeupEvent[] = [];
    const runtime = createSessionScheduleRuntime({
      onFire: (event) => fired.push(event),
    });

    const entry = runtime.create({
      label: "Check training loss",
      prompt: "Read tail of train.log",
      trigger: { kind: "cron", cron: "*/5 * * * *", maxRuns: 2 },
    });

    // At 19:00:00 -> fires at 19:05:00 and 19:10:00
    vi.advanceTimersByTime(5 * 60_000);
    expect(fired).toHaveLength(1);
    expect(fired[0]?.runNumber).toBe(1);
    expect(fired[0]?.final).toBe(false);
    expect(fired[0]?.nextRunAtIso).toBeDefined();
    expect(runtime.activeCount()).toBe(1);

    vi.advanceTimersByTime(5 * 60_000);
    expect(fired).toHaveLength(2);
    expect(fired[1]?.runNumber).toBe(2);
    expect(fired[1]?.final).toBe(true);
    expect(fired[1]?.nextRunAtIso).toBeUndefined();
    expect(runtime.activeCount()).toBe(0);
    expect(runtime.get(entry.id)?.status).toBe("completed");

    vi.advanceTimersByTime(15 * 60_000);
    expect(fired).toHaveLength(2);

    runtime.dispose();
  });

  it("cancels timers marked cancelOnUserInput when user input arrives", () => {
    const fired: ScheduledWakeupEvent[] = [];
    const runtime = createSessionScheduleRuntime({
      onFire: (event) => fired.push(event),
    });

    const autoCancel = runtime.create({
      label: "Short wait",
      prompt: "Check status",
      trigger: { kind: "after", delaySeconds: 60, cancelOnUserInput: true },
    });
    const keepAlive = runtime.create({
      label: "Persistent wait",
      prompt: "Keep checking",
      trigger: { kind: "after", delaySeconds: 60, cancelOnUserInput: false },
    });

    const cancelled = runtime.onUserInput();
    expect(cancelled.map((item) => item.id)).toEqual([autoCancel.id]);
    expect(runtime.activeCount()).toBe(1);

    vi.advanceTimersByTime(60_000);
    expect(fired.map((item) => item.scheduleId)).toEqual([keepAlive.id]);

    runtime.dispose();
  });

  it("enforces maxActiveSchedules and clears all timers on dispose", () => {
    const fired: ScheduledWakeupEvent[] = [];
    const runtime = createSessionScheduleRuntime({
      onFire: (event) => fired.push(event),
      maxActiveSchedules: 1,
    });

    runtime.create({
      label: "First",
      prompt: "Check 1",
      trigger: { kind: "after", delaySeconds: 20 },
    });

    expect(() =>
      runtime.create({
        label: "Second",
        prompt: "Check 2",
        trigger: { kind: "after", delaySeconds: 20 },
      }),
    ).toThrow(ScheduleError);

    runtime.dispose();
    vi.advanceTimersByTime(60_000);
    expect(fired).toHaveLength(0);
  });

  it("supports cancelling an active schedule cleanly", () => {
    const fired: ScheduledWakeupEvent[] = [];
    const runtime = createSessionScheduleRuntime({
      onFire: (event) => fired.push(event),
    });

    const entry = runtime.create({
      label: "Cancel me",
      prompt: "Should not run",
      trigger: { kind: "after", delaySeconds: 30 },
    });

    const cancelled = runtime.cancel(entry.id, "done early");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelReason).toBe("done early");

    vi.advanceTimersByTime(60_000);
    expect(fired).toHaveLength(0);
    expect(() => runtime.cancel(entry.id)).toThrow(ScheduleError);

    runtime.dispose();
  });

  it("re-arms when an OS timer wakes early and never double-fires the same cron minute", () => {
    const fired: ScheduledWakeupEvent[] = [];
    let currentTime = new Date(2026, 11, 6, 20, 10, 58).getTime();
    const pending: Array<{ id: number; callback: () => void; delayMs: number }> = [];
    let nextId = 1;

    const runtime = createSessionScheduleRuntime({
      onFire: (event) => fired.push(event),
      now: () => currentTime,
      setTimer: (callback, delayMs) => {
        const id = nextId++;
        pending.push({ id, callback, delayMs });
        return id;
      },
      clearTimer: (handle) => {
        const idx = pending.findIndex((item) => item.id === handle);
        if (idx >= 0) pending.splice(idx, 1);
      },
    });

    runtime.create({
      label: "Every 2 minutes",
      prompt: "Ping",
      trigger: { kind: "cron", cron: "*/2 * * * *", maxRuns: 3 },
    });

    // Run 1 target: 20:12:00.000
    expect(pending).toHaveLength(1);
    const run1 = pending.shift()!;
    currentTime = new Date(2026, 11, 6, 20, 12, 0, 5).getTime();
    run1.callback();
    expect(fired).toHaveLength(1);
    expect(fired[0]?.nextRunAtIso).toContain("20:14:00");

    // Run 2 target: 20:14:00.000, simulate Windows/libuv waking 10ms early at 20:13:59.990
    expect(pending).toHaveLength(1);
    const run2Early = pending.shift()!;
    currentTime = new Date(2026, 11, 6, 20, 13, 59, 990).getTime();
    run2Early.callback();

    // Must NOT have fired early; must have re-armed for the remaining 10ms
    expect(fired).toHaveLength(1);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.delayMs).toBe(10);

    // Now advance to 20:14:00.000 and run the re-armed callback
    const run2Exact = pending.shift()!;
    currentTime = new Date(2026, 11, 6, 20, 14, 0, 0).getTime();
    run2Exact.callback();
    expect(fired).toHaveLength(2);
    expect(fired[1]?.firedAtIso).toContain("20:14:00");
    // Next run must strictly advance to 20:16:00, never 20:14:00 again
    expect(fired[1]?.nextRunAtIso).toContain("20:16:00");

    runtime.dispose();
  });

  it("notifies onChange across create, fire, cancel, and dispose", () => {
    const snapshots: number[] = [];
    const runtime = createSessionScheduleRuntime({
      onFire: () => undefined,
      onChange: (active) => snapshots.push(active.length),
    });

    const first = runtime.create({
      label: "One",
      prompt: "Check 1",
      trigger: { kind: "after", delaySeconds: 10 },
    });
    const second = runtime.create({
      label: "Two",
      prompt: "Check 2",
      trigger: { kind: "after", delaySeconds: 30 },
    });

    vi.advanceTimersByTime(10_000);
    runtime.cancel(second.id);
    runtime.dispose();

    expect(first.id).toBeDefined();
    expect(snapshots).toEqual([1, 2, 1, 0, 0]);
  });
});
