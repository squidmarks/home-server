# The bench's Investment runtime: its deployment record

Mounted by `studios/investment-run.yml` as the throwaway agent-service's
`DEPLOYMENTS_DIR`. It holds no domain, so it needs no rendering.

`studio.json` offers the Investment Studio one service capability, web
research, read-only (`web_search`, `web_extract`; agent-studio ADR-0219). That
is its only route to the internet: there is no Tavily MCP server any more.
