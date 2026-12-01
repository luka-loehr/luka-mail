# Evidence Index

- `src/worker/budget.ts`: `MONTHLY_RESOURCE_CAPS`, `consumeMonthlyBudget`, `assertMonthlyBudgetAvailable`, `checkWorkerRequestBudget`, `getMonthlyBudgetReport`, `withBudgetGuards`.
- `migrations/0026_resource_budgets.sql`: `resource_usage_monthly` table definition.
- `src/worker/api.ts`: `GET /v1/budget` route handler.
- `openapi/openapi.json` & `scripts/generate-openapi.mjs`: `getMonthlyBudget` operation, `BudgetResourceUsage` and `MonthlyBudgetReport` schemas.
- `cli/src/main.rs`: `Command::Budget`, `parse_budget_month`, `execute_budget`, `format_budget_report`, and unit tests.
- `tests/budget.test.ts`: Worker unit and HTTP integration tests for spend caps and `GET /v1/budget`.
