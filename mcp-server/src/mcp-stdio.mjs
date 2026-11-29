/**
 * Minimal, spec-compliant JSON-RPC 2.0 MCP Stdio Server (zero external dependencies).
 * Supports initialize, ping, tools/list, tools/call, and notifications/progress.
 */
export class StdioMcpServer {
  constructor({ name, version }) {
    this.serverInfo = { name, version };
    this.tools = new Map(); // name -> { spec, handler }
    this._buffer = "";
    this._closed = false;
  }

  registerTool(spec, handler) {
    this.tools.set(spec.name, { spec, handler });
  }

  _write(obj) {
    if (this._closed) return;
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  _sendResult(id, result) {
    this._write({ jsonrpc: "2.0", id, result });
  }

  _sendError(id, code, message, data) {
    const error = data === undefined ? { code, message } : { code, message, data };
    this._write({ jsonrpc: "2.0", id, error });
  }

  sendNotification(method, params) {
    this._write({ jsonrpc: "2.0", method, params });
  }

  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (!method) {
      if (!isNotification) {
        this._sendError(id, -32600, "Invalid Request: missing method");
      }
      return;
    }

    if (isNotification) {
      // Notifications like notifications/initialized, notifications/cancelled do not receive responses.
      return;
    }

    try {
      if (method === "initialize") {
        const clientVersion = params?.protocolVersion || "2025-03-26";
        this._sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: this.serverInfo,
        });
        return;
      }

      if (method === "ping") {
        this._sendResult(id, {});
        return;
      }

      if (method === "tools/list") {
        const tools = Array.from(this.tools.values()).map(({ spec }) => ({
          name: spec.name,
          description: spec.description,
          inputSchema: spec.inputSchema,
        }));
        this._sendResult(id, { tools });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const entry = this.tools.get(toolName);
        if (!entry) {
          this._sendError(id, -32602, `Unknown tool: ${toolName}`);
          return;
        }

        const progressToken = params?._meta?.progressToken;
        const sendProgress =
          progressToken !== undefined && progressToken !== null
            ? ({ progress, message }) => {
                this.sendNotification("notifications/progress", {
                  progressToken,
                  progress,
                  message,
                });
              }
            : null;

        try {
          const result = await entry.handler(toolArgs, { sendProgress });
          this._sendResult(id, result);
        } catch (err) {
          this._sendResult(id, {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "error",
                    error: err?.message || String(err),
                  },
                  null,
                  2
                ),
              },
            ],
          });
        }
        return;
      }

      this._sendError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      this._sendError(id, -32603, err?.message || "Internal server error");
    }
  }

  start({ onClose } = {}) {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      this._buffer += chunk;
      const lines = this._buffer.split("\n");
      this._buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "").trim();
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          this._sendError(null, -32700, "Parse error: invalid JSON");
          continue;
        }
        // Dispatch asynchronously so concurrent pings/status calls don't block
        this._handleMessage(msg);
      }
    });

    process.stdin.on("end", () => {
      this._closed = true;
      onClose?.();
    });
  }
}
