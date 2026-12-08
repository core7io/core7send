/** What every route sees: the Worker's bindings and the request's own variables. */
import type { Principal } from "../core/tokens.ts";
import type { Env } from "../env.ts";

export type AppEnv = {
  Bindings: Env;
  Variables: {
    /** Set first, for every request; returned in x-request-id and every error body. */
    requestId: string;
    /** The authenticated application token, on /v1 routes that need one. */
    principal: Principal | undefined;
    /** The error code answered, for the request log. */
    errorCode: string | undefined;
    /** The message a send accepted or replayed, for the request log. */
    messageId: string | undefined;
  };
};
