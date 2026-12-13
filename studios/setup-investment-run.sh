#!/usr/bin/env bash
# One-time setup for the bench's throwaway Investment studio (investment-run.yml).
#   ~/infra/studios/setup-investment-run.sh
# Creates the investment_run Mongo user and writes investment-run.env beside the
# agent-studio checkout. The API keys (Anthropic, OpenAI, Alpaca, Tavily) are
# copied from the old benchmark-run.env when it exists, else from benchmark.env,
# else from the studios' studios.env; nothing is printed. Leaves an existing investment-run.env alone.
set -euo pipefail
. "$(dirname "$0")/../env.sh"
cd "$ENV_DIR"
ENV_FILE=investment-run.env
[ -f "$ENV_FILE" ] && { echo "$ENV_FILE already exists; leaving it alone."; exit 0; }
SRC=""
for f in benchmark-run.env benchmark.env studios.env; do [ -f "$f" ] && { SRC=$f; break; }; done
[ -n "$SRC" ] || { echo "no benchmark-run.env, benchmark.env or studios.env to copy the API keys from" >&2; exit 1; }

ROOT_PW=$(grep '^MONGO_ROOT_PASSWORD=' "$MONGO_ENV" | cut -d= -f2)
DB_PW=$(openssl rand -hex 24)
# The password goes through the environment, not the command line, so it stays out of ps.
docker exec -e RUN_PW="$DB_PW" "$MONGO_CONTAINER" mongosh --quiet "mongodb://root:${ROOT_PW}@localhost:27017/?authSource=admin" --eval '
  const a = db.getSiblingDB("admin");
  const roles = [{ role: "readWrite", db: "investment_run" }];
  if (!a.getUser("investment_run")) a.createUser({ user: "investment_run", pwd: process.env.RUN_PW, roles });
  else a.updateUser("investment_run", { pwd: process.env.RUN_PW, roles });
' >/dev/null

val() { grep "^$1=" "$SRC" | head -1 | cut -d= -f2-; }
mkdir -p investment-run-state
umask 077
{
  echo "BENCH_MODEL=$(val BENCH_MODEL || true)"
  echo "INVESTMENT_RUN_DB_PASSWORD=$DB_PW"
  echo "SECRETS_ENCRYPTION_KEY=$(openssl rand -base64 32)"
  echo "MCP_INTERNAL_API_KEY=$(openssl rand -hex 24)"
  echo "PANEL_TOKEN_SECRET=$(openssl rand -hex 32)"
  for k in ANTHROPIC_API_KEY ANTHROPIC_WORKSPACE_ID OPENAI_API_KEY ALPACA_API_KEY ALPACA_SECRET_KEY TAVILY_API_KEY; do echo "$k=$(val $k || true)"; done
} > "$ENV_FILE"
sed -i 's/^BENCH_MODEL=$/BENCH_MODEL=claude-sonnet-5/' "$ENV_FILE"
chmod 600 "$ENV_FILE"
echo "wrote $ENV_FILE (mode 600) from $SRC, and set the investment_run database user"
[ "$SRC" = benchmark-run.env ] && echo "benchmark-run.env and the benchmark_run user are no longer used; remove them when you like."
exit 0
