import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionScheduleRuntime } from "../../domains/schedule/runtime";
import {
  buildSchedulePromptText,
  handleScheduleCommand,
  isScheduleLocalCommand,
  isSchedulePromptCommand,
} from "./scheduleCommands";

describe("schedule slash commands", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 6, 19, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("distinguishes local management subcommands from agent-routed /schedule requests", () => {
    expect(isScheduleLocalCommand("/schedule")).toBe(true);
    expect(isScheduleLocalCommand("/schedule list")).toBe(true);
    expect(isScheduleLocalCommand("/schedule list --all")).toBe(true);
    expect(isScheduleLocalCommand("/schedule cancel sch_1234abcd")).toBe(true);
    expect(isScheduleLocalCommand("/schedule clear")).toBe(true);
    expect(isScheduleLocalCommand("/schedule help")).toBe(true);

    expect(isScheduleLocalCommand("/schedule in 10m check train.log")).toBe(false);
    expect(isSchedulePromptCommand("/schedule in 10m check train.log")).toBe(true);
    expect(isSchedulePromptCommand("/schedule every 15m check download")).toBe(true);
    expect(isSchedulePromptCommand("/schedule")).toBe(false);
    expect(isSchedulePromptCommand("/schedule list")).toBe(false);

    const prompt = buildSchedulePromptText("/schedule in 10m check train.log");
    expect(prompt).toContain("in 10m check train.log");
    expect(prompt).toContain("schedule_create");
  });

  it("lists, cancels, and clears schedules via local commands", () => {
    const logs: string[] = [];
    const runtime = createSessionScheduleRuntime({ onFire: () => undefined });
    const entry = runtime.create({
      label: "Check model",
      prompt: "Read train.log",
      trigger: { kind: "after", delaySeconds: 60 },
    });

    handleScheduleCommand("/schedule list", { runtime, logSystem: (m) => logs.push(m) });
    expect(logs.at(-1)).toContain(entry.id);
    expect(logs.at(-1)).toContain("Check model");

    handleScheduleCommand(`/schedule cancel ${entry.id}`, {
      runtime,
      logSystem: (m) => logs.push(m),
    });
    expect(logs.at(-1)).toContain(`Cancelled schedule ${entry.id}`);
    expect(runtime.activeCount()).toBe(0);

    runtime.create({
      label: "Another",
      prompt: "Check 2",
      trigger: { kind: "after", delaySeconds: 60 },
    });
    handleScheduleCommand("/schedule clear", { runtime, logSystem: (m) => logs.push(m) });
    expect(logs.at(-1)).toContain("Cleared 1 active schedule");
    expect(runtime.activeCount()).toBe(0);

    runtime.dispose();
  });
});
