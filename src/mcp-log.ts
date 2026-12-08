export interface McpRequestDescription {
  label: string;
  detail: string;
  icon: string;
}

interface MethodDescription {
  detail: string;
  icon: string;
}

const METHOD_DETAILS: Record<string, MethodDescription> = {
  initialize: { detail: "initialize session", icon: "•" },
  "notifications/initialized": { detail: "client initialized", icon: "✓" },
  "notifications/cancelled": { detail: "request cancelled", icon: "✖" },
  "notifications/progress": { detail: "progress update", icon: "⏳" },
  "notifications/message": { detail: "logging notification", icon: "💬" },
  "notifications/roots/list_changed": { detail: "roots changed", icon: "📣" },
  "notifications/resources/list_changed": {
    detail: "resource list changed",
    icon: "📣",
  },
  "notifications/tools/list_changed": {
    detail: "tool list changed",
    icon: "📣",
  },
  "notifications/prompts/list_changed": {
    detail: "prompt list changed",
    icon: "📣",
  },
  "notifications/elicitation/complete": {
    detail: "elicitation completed",
    icon: "✓",
  },
  "server/discover": { detail: "discover server capabilities", icon: "🔍" },
  ping: { detail: "ping", icon: "⚡" },
  "tools/list": { detail: "list tools", icon: "🧰" },
  "resources/list": { detail: "list resources", icon: "📚" },
  "resources/templates/list": {
    detail: "list resource templates",
    icon: "🗂️",
  },
  "resources/read": { detail: "read resource", icon: "📖" },
  "resources/subscribe": { detail: "subscribe to resource", icon: "📡" },
  "resources/unsubscribe": { detail: "unsubscribe from resource", icon: "📡" },
  "prompts/list": { detail: "list prompts", icon: "💬" },
  "prompts/get": { detail: "get prompt", icon: "💬" },
  "completion/complete": {
    detail: "complete prompt or resource",
    icon: "⌨",
  },
  "logging/setLevel": { detail: "set logging level", icon: "⚙" },
  "tasks/get": { detail: "get task", icon: "📋" },
  "tasks/result": { detail: "get task result", icon: "📋" },
  "tasks/cancel": { detail: "cancel task", icon: "✖" },
  "tasks/list": { detail: "list tasks", icon: "📋" },
  "tasks/submit": { detail: "submit task", icon: "📋" },
};

export function describeMcpMessage(message: unknown): McpRequestDescription {
  if (Array.isArray(message)) {
    return {
      label: "MCP batch",
      detail: `${message.length} message${message.length === 1 ? "" : "s"}`,
      icon: "•",
    };
  }
  if (!isRecord(message) || typeof message.method !== "string") {
    return {
      label: "MCP",
      detail: "invalid JSON-RPC message",
      icon: "•",
    };
  }

  if (message.method === "tools/call") return describeToolCall(message.params);
  const description = Object.hasOwn(METHOD_DETAILS, message.method)
    ? METHOD_DETAILS[message.method]
    : undefined;
  if (!description)
    return { label: "MCP", detail: "unknown method", icon: "•" };
  return {
    label: message.method,
    detail: description.detail,
    icon: description.icon,
  };
}

function describeToolCall(params: unknown): McpRequestDescription {
  if (!isRecord(params) || typeof params.name !== "string") {
    return {
      label: "tools/call",
      detail: "tool name missing",
      icon: "•",
    };
  }
  if (params.name === "run") {
    return {
      label: "run",
      detail: "tools/call · sandboxed command",
      icon: "🛠️",
    };
  }
  if (params.name === "run_sudo") {
    return {
      label: "run_sudo",
      detail: "tools/call · local root approval",
      icon: "🔐",
    };
  }
  return {
    label: "tools/call",
    detail: "unknown tool",
    icon: "•",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
