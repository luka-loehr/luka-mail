# Operations Audit Report: Hard Monthly Spend Caps & `GET /v1/budget`

Run: `20261201-091500-operations-spend-caps-budget-api-audit-reviewer`
Track: `operations`
Scope: `spend-caps-budget-api`
Repository state: `cb3e541` + `helper/budget-api-cli`

## Scope reviewed

- `src/worker/budget.ts`: hard monthly software caps (`MONTHLY_RESOURCE_CAPS`), atomic D1 `INSERT ... ON CONFLICT DO UPDATE ... WHERE used + excluded.used <= ?`, per-isolate circuit breaker, R2/Queue/Email/AI binding proxies, and `getMonthlyBudgetReport`.
- `migrations/0026_resource_budgets.sql` & `src/worker/maintenance.ts`: `resource_usage_monthly` table schema, composite primary key `(month, resource)`, and 18-month retention pruning.
- `src/worker/api.ts`: authenticated read-only `GET /v1/budget` endpoint (`requireApiKey`, `auditRequest`, `requireScope("account:read")`, unrestricted-key tenancy guard, strict `YYYY-MM` validation, `Cache-Control: no-store`).
- `src/worker/index.ts`: fail-closed HTTP 429 `resource_budget_exceeded` and non-retrying queue `ack()` on tripped caps.
- `wrangler.jsonc.example`: synced `limits.cpu_ms = 30000` matching `wrangler.jsonc` with zero personal data.
- `openapi/openapi.json` & `scripts/generate-openapi.mjs`: OpenAPI 3.1.0 contract parity across Worker, Rust CLI, and Apple client.
- `cli/src/main.rs`: `lmail budget [--month YYYY-MM] [--json]` with client-side month validation and ANSI/BiDi terminal output sanitization.

## Findings

0 open findings. All reviewed controls meet security, tenancy, input validation, and operational resilience requirements and are recorded in `PASS-20261201-001`.

## Verification

- Verified atomic cap enforcement, binding guards, queue fail-closed `ack()`, Worker 429 behavior, and `GET /v1/budget` auth/scope/tenancy/validation/data accuracy in `tests/budget.test.ts` and `npm run test:all`.
- Verified CLI argument validation, `--json` output, and terminal escape sanitization in `cd cli && cargo test`.
- Verified OpenAPI 3.1.0 3-way contract parity via `npm run openapi:check` and `tests/openapi-contract.test.ts`.
