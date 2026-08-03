import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerLoopCommand } from "./pi/commands.js";
import { LoopRuntime } from "./pi/runtime.js";
import { registerLoopTools } from "./pi/tools.js";

export default function piLoopExtension(pi: ExtensionAPI): void {
  let runtime: LoopRuntime | undefined;
  let lifecycleGeneration = 0;

  const currentRuntime = (ctx: ExtensionContext): LoopRuntime => {
    const active = runtime;
    if (active === undefined) throw new Error("pi-loop is unavailable before session_start");
    active.assertContext(ctx);
    return active;
  };

  registerLoopTools(pi, currentRuntime);
  registerLoopCommand(pi, currentRuntime);

  pi.on("session_start", async (_event, ctx) => {
    const generation = ++lifecycleGeneration;
    const previous = runtime;
    runtime = undefined;
    await previous?.shutdown(ctx);
    const created = await LoopRuntime.create(pi, ctx);
    if (generation !== lifecycleGeneration) {
      await created.shutdown(ctx);
      return;
    }
    runtime = created;
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    lifecycleGeneration += 1;
    const active = runtime;
    runtime = undefined;
    await active?.shutdown(ctx);
    ctx.ui.setStatus("pi-loop", undefined);
  });

  pi.on("session_tree", async (_event, ctx) => {
    const active = runtime;
    if (active === undefined) return;
    try {
      active.refreshContext(ctx);
    } catch {
      // A late tree event from a replaced session must not refresh stale references.
    }
  });

  pi.on("input", async (event, ctx) => {
    const active = runtime;
    if (active === undefined) return;
    try {
      await active.onInput(ctx, event.source, event.text);
    } catch {
      // Stale lifecycle events are ignored; scheduler failures publish their own diagnostics.
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const active = runtime;
    if (active === undefined) return;
    try {
      return await active.onBeforeAgentStart(ctx, event.prompt);
    } catch {
      // Never inject controller context into an uncorrelated or stale run.
      return;
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const active = runtime;
    if (active === undefined) return;
    try {
      await active.onAgentSettled(ctx);
    } catch {
      // Runtime diagnostics are surfaced in status without coupling Pi's event loop to them.
    }
  });
}
