export const capabilityTypes = ["skill", "workflow", "plugin", "mcp_server", "subagent", "hook", "setting", "tool"] as const;
export const sortColumns = ["name", "status", "heartbeat", "24h", "7d"] as const;

export type CapabilityFilter = (typeof capabilityTypes)[number] | "all";
export type SortColumn = (typeof sortColumns)[number];
export type Sort = { column: SortColumn; direction: "ascending" | "descending" };
const agentTabs = ["capabilities", "sessions", "limits"] as const;
export type AgentTab = (typeof agentTabs)[number];
export type AgentSearchParams = Record<string, string | string[] | undefined>;

export type AgentListState = {
  query: string;
  type: CapabilityFilter;
  sort: Sort;
};

export function initialDirection(column: SortColumn): Sort["direction"] {
  return column === "name" ? "ascending" : "descending";
}

function firstValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function readAgentListState(read: (name: string) => string | null | undefined): AgentListState {
  const query = read("q") ?? "";
  const requestedType = read("type");
  const requestedColumn = read("sort");
  const type = capabilityTypes.find((value) => value === requestedType) ?? "all";
  const column = sortColumns.find((value) => value === requestedColumn) ?? "status";
  const direction = read("dir");
  return {
    query,
    type,
    sort: { column, direction: direction === "ascending" || direction === "descending" ? direction : initialDirection(column) },
  };
}

export function parseAgentListState(params: Pick<URLSearchParams, "get"> | null): AgentListState {
  return readAgentListState((name) => params?.get(name));
}

export function agentListParams(state: AgentListState, current?: URLSearchParams): URLSearchParams {
  const params = new URLSearchParams(current);
  for (const [name, value] of [
    ["q", state.query],
    ["type", state.type === "all" ? "" : state.type],
    ["sort", state.sort.column === "status" ? "" : state.sort.column],
    ["dir", state.sort.direction === initialDirection(state.sort.column) ? "" : state.sort.direction],
  ]) {
    if (value) params.set(name, value);
    else params.delete(name);
  }
  return params;
}

export function getAgentDetailHref(uuid: string, origin: { from: "agents"; state: AgentListState } | { from: "settings" }) {
  const params = new URLSearchParams({ from: origin.from });
  if (origin.from === "settings") params.set("tab", "limits");
  const query = origin.from === "agents" ? agentListParams(origin.state, params) : params;
  return `/agents/${encodeURIComponent(uuid)}?${query}`;
}

export function getAgentBackLink(query: AgentSearchParams, canViewAgents: boolean) {
  if (!canViewAgents || firstValue(query.from) === "settings") {
    return { href: "/settings", destination: "settings" } as const;
  }
  const state = readAgentListState((name) => firstValue(query[name]));
  const params = agentListParams(state).toString();
  return { href: params ? `/agents?${params}` : "/agents", destination: "agents" } as const;
}

export function getAgentTab(query: AgentSearchParams): AgentTab {
  const requested = firstValue(query.tab);
  return agentTabs.find((tab) => tab === requested) ?? "capabilities";
}
