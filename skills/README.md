# MCP skills

- [core7send-mcp](core7send-mcp/SKILL.md): sending, status, uncertainty recovery, cancellation, and logs.
- [core7send-mcp-setup](core7send-mcp-setup/SKILL.md): installing and connecting the stdio server with a scoped token.

These are portable skill folders with discovery metadata. The MCP package includes them in
`dist/skills`. Copy the folders into your agent host's skill directory. Skills do not contain
credentials and do not install or authorize the MCP connection themselves. The server's credential
enforces grants. See [MCP configuration](../packages/mcp/README.md) and
[API documentation](../docs/API.md).
