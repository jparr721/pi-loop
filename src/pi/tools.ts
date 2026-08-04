import { Type } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ScheduleWakeupInput, WakeupResult } from "../loop/controller.js";
import {
  CompactTextComponent,
  type CronCreateDetails,
  type CronDeleteDetails,
  type CronListDetails,
  renderCronCreate,
  renderCronDelete,
  renderCronList,
  renderCronListCompact,
  renderToolCall,
} from "./render.js";

export interface CronCreateInput {
  readonly cron: string;
  readonly prompt: string;
  readonly recurring?: boolean;
  readonly durable?: boolean;
}

export interface LoopToolRuntime {
  createCron(input: CronCreateInput): Promise<CronCreateDetails>;
  listJobs(): Promise<CronListDetails>;
  deleteJob(id: string): Promise<CronDeleteDetails>;
  scheduleWakeup(input: ScheduleWakeupInput): Promise<WakeupResult>;
  assertContext(ctx: ExtensionContext): void;
}

export type RuntimeLookup = (ctx: ExtensionContext) => LoopToolRuntime;

const CronCreateParameters = Type.Object(
  {
    cron: Type.String({ description: "Five-field cron expression", maxLength: 256 }),
    prompt: Type.String({ description: "Literal natural-language prompt" }),
    recurring: Type.Optional(
      Type.Boolean({ description: "Repeat after each occurrence (default true)" }),
    ),
    durable: Type.Optional(
      Type.Boolean({ description: "Persist for this Pi session in the project (default false)" }),
    ),
  },
  { additionalProperties: false },
);

const CronListParameters = Type.Object({}, { additionalProperties: false });

const CronDeleteParameters = Type.Object(
  { id: Type.String({ description: "Eight-character pi-loop job ID" }) },
  { additionalProperties: false },
);

const ScheduleWakeupParameters = Type.Object(
  {
    delaySeconds: Type.Optional(
      Type.Integer({ minimum: 60, maximum: 3_600, description: "Delay before the next iteration" }),
    ),
    reason: Type.Optional(
      Type.String({ description: "Non-executable status reason (maximum 2,000 UTF-8 bytes)" }),
    ),
    prompt: Type.Optional(
      Type.String({ description: "Replacement prompt for the next iteration" }),
    ),
    stop: Type.Optional(Type.Literal(true, { description: "Stop this self-paced loop" })),
  },
  { additionalProperties: false },
);

function textResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details };
}

function resultText(result: AgentToolResult<unknown>): string {
  return result.content
    .filter(
      (part): part is Extract<(typeof result.content)[number], { type: "text" }> =>
        part.type === "text",
    )
    .map(({ text }) => text)
    .join("\n");
}

export function registerLoopTools(pi: ExtensionAPI, lookup: RuntimeLookup): void {
  pi.registerTool({
    name: "CronCreate",
    label: "Create Cron",
    description:
      "Create a scheduled literal prompt. Cron uses exactly five local-time fields. Defaults: recurring true, durable false.",
    promptSnippet: "Create a fixed scheduled prompt",
    parameters: CronCreateParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = lookup(ctx);
      const details = await runtime.createCron(params);
      return textResult(renderCronCreate(details), details);
    },
    renderCall(args) {
      return new CompactTextComponent(renderToolCall("CronCreate", args));
    },
    renderResult(result) {
      return new CompactTextComponent(resultText(result));
    },
  });

  pi.registerTool({
    name: "CronList",
    label: "List Cron Jobs",
    description:
      "List active pi-loop jobs for the current Pi session with prompt previews redacted.",
    promptSnippet: "List scheduled prompts",
    parameters: CronListParameters,
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const runtime = lookup(ctx);
      const details = await runtime.listJobs();
      return textResult(renderCronList(details), details);
    },
    renderCall() {
      return new CompactTextComponent("CronList");
    },
    renderResult(result) {
      return new CompactTextComponent(renderCronListCompact(result.details as CronListDetails));
    },
  });

  pi.registerTool({
    name: "CronDelete",
    label: "Delete Cron Job",
    description: "Delete one pi-loop job by its eight-character ID.",
    promptSnippet: "Delete a scheduled prompt",
    parameters: CronDeleteParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = lookup(ctx);
      const details = await runtime.deleteJob(params.id);
      return textResult(renderCronDelete(details), details);
    },
    renderCall(args) {
      return new CompactTextComponent(renderToolCall("CronDelete", args));
    },
    renderResult(result) {
      return new CompactTextComponent(resultText(result));
    },
  });

  pi.registerTool({
    name: "ScheduleWakeup",
    label: "Schedule Wakeup",
    description:
      "During the active self-paced pi-loop iteration, schedule the next turn in 60–3600 seconds, optionally record a non-executable reason or replace its prompt, or stop with { stop: true }.",
    promptSnippet: "Reschedule or stop an active self-paced loop",
    parameters: ScheduleWakeupParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = lookup(ctx);
      const details = await runtime.scheduleWakeup(params);
      const reason = details.reason === null ? "" : ` Reason: ${details.reason}`;
      const text =
        details.decision === "stopped"
          ? `Stopped self-paced pi-loop job ${details.jobId}.${reason}`
          : `Scheduled pi-loop job ${details.jobId} in ${details.delaySeconds} seconds${details.promptReplaced ? " with a replacement prompt" : ""}.${reason}`;
      return textResult(text, details);
    },
    renderCall(args) {
      return new CompactTextComponent(renderToolCall("ScheduleWakeup", args));
    },
    renderResult(result) {
      return new CompactTextComponent(resultText(result));
    },
  });
}
