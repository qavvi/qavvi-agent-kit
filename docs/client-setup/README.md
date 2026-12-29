# Connect an MCP client

For service discovery and reviewed tool calls, [install the Agent Kit](../README.md#install-the-agent-kit) and use the local MCP bridge below. Use an absolute path to Node if your desktop client does not inherit your shell PATH.

For model inference in a Chat Completions client, choose the [confidential GPU relay](../private-relay.md) or [pair a model you run](../private-worker.md). These use separate local HTTP endpoints.

For Claude Desktop, Cursor and other clients supporting `mcpServers`, adapt this configuration:

```json
{
  "mcpServers": {
    "qavvi": {
      "command": "node",
      "args": ["/absolute/path/qavvi-agent-kit/bin/qavvi.mjs", "mcp"]
    }
  }
}
```

For Codex, add to your MCP configuration:

```toml
[mcp_servers.qavvi]
command = "node"
args = ["/absolute/path/qavvi-agent-kit/bin/qavvi.mjs", "mcp"]
```

Restart or reconnect your client and confirm the eight default tools appear. To add a ninth tool for [offline transaction readiness](../mcp-tools-reference.md#check-a-signed-transaction-offline), set all three readiness variables in the bridge environment and reconnect. Ask it to search and quote a service first. Enable human tool approval for service execution.

`QAVVI_URL` defaults to `https://qavvi.xyz`. HTTPS is required outside localhost. Do not add treasury keys to client configuration. Hosted Streamable HTTP is also available at `https://qavvi.xyz/api/mcp`; its tool set can differ from this local bridge.
