import { runScheduled } from "./core/maintenance.ts";
import type { Env } from "./env.ts";
import { app } from "./http/app.ts";
import { scheduledDepsFor } from "./runtime.ts";

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      runScheduled(scheduledDepsFor(env)).then((summary) => {
        console.log(JSON.stringify({ event: "scheduled", ...summary }));
      }),
    );
    // One minute trigger drives delivery and invokes a bounded management step through
    // the private binding. Management credentials never enter this Worker.
    if (env.DELIVERY_MODE === "ses" && env.PROVISIONER) {
      ctx.waitUntil(
        env.PROVISIONER.fetch("https://provisioner.internal/run", { method: "POST" })
          .then((response) => {
            if (!response.ok) throw new Error("Provisioning trigger failed");
          })
          .catch(() => {
            console.error(JSON.stringify({ event: "provisioning_trigger_failed" }));
          }),
      );
    }
  },
} satisfies ExportedHandler<Env>;
