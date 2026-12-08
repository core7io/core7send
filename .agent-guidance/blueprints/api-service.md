# API service starting shape

Choose the runtime, API framework, persistence, and deployment approach from
[technology preferences](../preferences/technology.md). Follow the framework's
native conventions and document actual commands and API entry points locally.

For a new Cloudflare API, Hono can handle HTTP input and call a named feature
operation using the Worker's bindings. Call another Worker through a service
binding, not its public URL. Keep Node tooling separate from the Worker
runtime; check behavior that depends on that runtime there.

| Home | Responsibility |
| --- | --- |
| Routes / handlers | Parse and validate transport input; map results to responses |
| Named features | Business operations and rules, with clear inputs and results |
| Integrations | Database and external-service mechanics |
| Application setup | Configure and connect those pieces; own lifecycle |

A small service may fit in a few files. Keep transport errors and domain outcomes
distinct where that clarifies behavior. Make authentication, validation, transaction
boundaries, and relevant retry behavior visible where they apply. Do not add
repositories, buses, or dependency-injection machinery without a concrete benefit.

When people and agents are intended clients, give their adapters the same
feature operations. For example, `POST /orders/:id/cancel` and an `orders.cancel`
MCP tool can call the same `cancelOrder` operation. Each adapter validates its
transport input, verified identity and explicit target; the owning feature keeps
the business rules and storage authority. Tool descriptions explain when to use
an operation and what its result means.

Start with a representative request through the real boundaries. Test useful
public behavior and important failure cases. Use [code design](../guidance/code-design.md)
for cohesion and explicit effects.
