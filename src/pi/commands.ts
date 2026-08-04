import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { parseLoopDuration } from "../cron/duration.js";
import type { SchedulerJob } from "../domain/types.js";
import { cronListDetails, renderCronListCompact } from "./render.js";
import type { LoopCommandRuntime } from "./runtime.js";

const JOB_ID = /^[0-9a-f]{8}$/;
const DURATION_TOKEN = /^\d+[smhd]$/;

export type ParsedLoopCommand =
  | {
      readonly action: "create";
      readonly loop: Parameters<LoopCommandRuntime["createCommandLoop"]>[0];
    }
  | { readonly action: "status" }
  | { readonly action: "list" }
  | { readonly action: "cancel"; readonly id?: string }
  | { readonly action: "repair"; readonly confirmed: boolean }
  | { readonly action: "help" };

export function parseLoopCommand(args: string): ParsedLoopCommand {
  const input = args.trim();
  if (input === "help" || input === "--help") return { action: "help" };
  if (input === "status") return { action: "status" };
  if (input === "list") return { action: "list" };
  if (input === "cancel") return { action: "cancel" };
  if (input.startsWith("cancel ")) {
    const id = input.slice("cancel ".length).trim();
    if (!JOB_ID.test(id)) throw new TypeError("cancel requires one eight-character job ID");
    return { action: "cancel", id };
  }
  if (input === "repair") return { action: "repair", confirmed: false };
  if (input === "repair --yes") return { action: "repair", confirmed: true };
  if (input.startsWith("repair ")) throw new TypeError("usage: /loop repair [--yes]");

  const separator = input.search(/\s/);
  const first = separator < 0 ? input : input.slice(0, separator);
  if (DURATION_TOKEN.test(first)) {
    const duration = parseLoopDuration(first);
    const prompt = separator < 0 ? "" : input.slice(separator).trim();
    return {
      action: "create",
      loop: {
        kind: "fixed",
        cron: duration.cron,
        scheduleLabel: duration.label,
        promptMode: prompt.length === 0 ? "maintenance" : "inline",
        prompt,
      },
    };
  }

  return {
    action: "create",
    loop: {
      kind: "self-paced",
      promptMode: input.length === 0 ? "maintenance" : "inline",
      prompt: input,
    },
  };
}

function loopChoice(job: SchedulerJob): string {
  const cadence = job.kind === "wakeup" ? "self-paced" : (job.cron ?? "fixed");
  return `${job.id} · ${cadence} · ${job.promptMode === "maintenance" ? "maintenance" : "inline prompt"}`;
}

async function cancelLoop(
  runtime: LoopCommandRuntime,
  id: string | undefined,
  ctx: ExtensionCommandContext,
): Promise<string> {
  const jobs = await runtime.rawJobs();
  let selectedId = id;
  if (selectedId === undefined) {
    if (jobs.length === 0) return "No active pi-loop jobs.";
    if (jobs.length === 1) selectedId = jobs[0]?.id;
    else if (!ctx.hasUI) {
      throw new Error(
        "Multiple pi-loop jobs are active; /loop cancel requires an ID in non-UI mode.",
      );
    } else {
      const selection = await ctx.ui.select("Cancel which pi-loop job?", jobs.map(loopChoice));
      if (selection === undefined) return "Cancellation dismissed.";
      selectedId = selection.slice(0, 8);
    }
  }
  if (selectedId === undefined) return "No active pi-loop jobs.";
  const result = await runtime.deleteJob(selectedId);
  return result.deleted
    ? `Cancelled pi-loop job ${selectedId}. Any active agent run will finish.`
    : `No pi-loop job ${selectedId}.`;
}

async function repairStorage(
  runtime: LoopCommandRuntime,
  confirmed: boolean,
  ctx: ExtensionCommandContext,
): Promise<string> {
  if (!ctx.hasUI && !confirmed) {
    throw new Error("Non-UI repair requires explicit confirmation: /loop repair --yes");
  }
  const preview = await runtime.repairPreview();
  if (ctx.hasUI) {
    const accepted = await ctx.ui.confirm(
      "Repair pi-loop storage?",
      `Restore validated backup ${preview.sourcePath} to ${preview.destinationPath}? Any invalid primary will be retained as a diagnostic.`,
    );
    if (!accepted) return "Repair dismissed.";
  }
  const result = await runtime.repair();
  const diagnostic =
    result.diagnosticPath === null
      ? " No invalid primary was present."
      : ` Invalid data saved to ${result.diagnosticPath}.`;
  return `Repaired pi-loop storage from ${result.sourcePath}.${diagnostic}`;
}

export type CommandRuntimeLookup = (ctx: ExtensionContext) => LoopCommandRuntime;

export function registerLoopCommand(pi: ExtensionAPI, lookup: CommandRuntimeLookup): void {
  pi.registerCommand("loop", {
    description:
      "Start a fixed, self-paced, or maintenance loop; or use status, list, cancel, and repair.",
    handler: async (args, ctx) => {
      try {
        const runtime = lookup(ctx);
        runtime.assertContext(ctx);
        const parsed = parseLoopCommand(args);
        switch (parsed.action) {
          case "help":
            ctx.ui.notify(
              "Usage: /loop [<duration>] [prompt] | /loop status | list | cancel [id] | repair [--yes]",
              "info",
            );
            return;
          case "status":
            ctx.ui.notify(await runtime.statusSummary(), "info");
            return;
          case "list": {
            const details = cronListDetails(await runtime.rawJobs(), runtime.schedulerStatus());
            ctx.ui.notify(renderCronListCompact(details), "info");
            return;
          }
          case "cancel":
            ctx.ui.notify(await cancelLoop(runtime, parsed.id, ctx), "info");
            return;
          case "repair":
            ctx.ui.notify(await repairStorage(runtime, parsed.confirmed, ctx), "info");
            return;
          case "create": {
            const result = await runtime.createCommandLoop(parsed.loop);
            if (result.warning !== undefined) ctx.ui.notify(result.warning, "warning");
            const mode = parsed.loop.kind === "fixed" ? result.scheduleLabel : "self-paced";
            ctx.ui.notify(
              `Started ${result.job.id} now · ${mode} · ${result.job.durable ? "durable" : "session-only"}.`,
              "info",
            );
            return;
          }
        }
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
