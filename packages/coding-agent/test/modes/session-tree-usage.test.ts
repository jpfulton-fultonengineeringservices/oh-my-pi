import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import type { Usage } from "@oh-my-pi/pi-ai";
import { getSessionTreeUsage } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { MAIN_AGENT_ID, type AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentCostSnapshot } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";

/** Resolved root session file — children live in the artifacts dir (stem minus .jsonl). */
const rootFile = path.resolve("sessions", "root.jsonl");
const artifactsDir = rootFile.slice(0, -".jsonl".length);

function ref(id: string, overrides: {
  parentId?: string;
  sessionFile?: string | null;
  cost?: number;
  kind?: "advisor";
} = {}): AgentRef {
  const cost = overrides.cost;
  const metrics = cost === undefined ? undefined : { tokens: 1, requests: 1, tools: 0, cost, durationMs: 0 };
  return {
    id,
    generation: 1,
    displayName: id,
    kind: overrides.kind ?? (id === MAIN_AGENT_ID ? "main" as const : "sub" as const),
    parentId: overrides.parentId ?? (id === MAIN_AGENT_ID ? undefined : MAIN_AGENT_ID),
    status: "parked",
    session: null,
    sessionFile: overrides.sessionFile ?? (id === MAIN_AGENT_ID ? rootFile : null),
    createdAt: Date.now(),
    lastActivity: Date.now(),
    history: cost !== undefined ? { directCost: cost, metrics } : undefined,
  };
}

function makeMainSessionManager(directCost: number, file: string, sid = "main-session") {
  return {
    getSessionId: () => sid,
    getSessionFile: () => file || undefined,
    getUsageStatistics: () => ({
      input: 10000, output: 5000, cacheRead: 2000, cacheWrite: 500,
      orchestrationInput: 0, orchestrationOutput: 0, orchestrationCacheRead: 0,
      premiumRequests: 0, totalTokens: 17000, cost: directCost, subagentCost: 0,
    }),
  };
}

describe("getSessionTreeUsage", () => {
  it("emits a root-main node with direct cost", () => {
    const result = getSessionTreeUsage({
      refs: [],
      observers: new SessionObserverRegistry(),
      rootSessionFile: rootFile,
      sessionCosts: new WeakMap(),
      mainSessionManager: makeMainSessionManager(1.0, rootFile),
      mainAdvisorCost: 0,
      epoch: 1,
    });
    expect(result).not.toBeUndefined();
    expect(result.rootSessionId).toBe("main-session");
    expect(result.complete).toBe(true);
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0].kind).toBe("main");
    expect(result.nodes[0].directCost).toBe(1.0);
  });

  it("includes child and grandchild nodes with correct parentage, plus root and child advisors", () => {
    const childFile = path.join(artifactsDir, "Child.jsonl");
    const grandchildFile = path.join(artifactsDir, "Grand.jsonl");
    const rootAdvFile = path.join(artifactsDir, "__advisor.jsonl");
    const childAdvFile = path.join(artifactsDir, "Child", "__advisor.jsonl");
    const result = getSessionTreeUsage({
      refs: [
        ref("Child", { parentId: MAIN_AGENT_ID, sessionFile: childFile, cost: 2.0 }),
        ref("Grand", { parentId: "Child", sessionFile: grandchildFile, cost: 3.0 }),
        ref(`${MAIN_AGENT_ID}/advisor`, { kind: "advisor", parentId: MAIN_AGENT_ID, sessionFile: rootAdvFile, cost: 0.4 }),
        ref("Child/advisor", { kind: "advisor", parentId: "Child", sessionFile: childAdvFile, cost: 0.1 }),
      ],
      observers: new SessionObserverRegistry(),
      rootSessionFile: rootFile,
      sessionCosts: new WeakMap(),
      mainSessionManager: makeMainSessionManager(1.0, rootFile),
      mainAdvisorCost: 0.4,
      epoch: 1,
    });
    expect(result.complete).toBe(true);
    // Root main
    expect(result.nodes.find(n => n.kind === "main")?.directCost).toBe(1.0);
    // Child
    const child = result.nodes.find(n => n.id === "Child")!;
    expect(child.directCost).toBe(2.0);
    expect(child.parentId).toBe(MAIN_AGENT_ID);
    // Grandchild
    const grand = result.nodes.find(n => n.id === "Grand")!;
    expect(grand.directCost).toBe(3.0);
    expect(grand.parentId).toBe("Child");
    // Root advisor
    const rootAdv = result.nodes.find(n => n.id === `${MAIN_AGENT_ID}/advisor`);
    expect(rootAdv).not.toBeUndefined();
    expect(rootAdv!.directCost).toBe(0.4);
    expect(rootAdv!.kind).toBe("advisor");
    expect(rootAdv!.parentId).toBe(MAIN_AGENT_ID);
    // Child advisor — emitted as its own node
    const childAdv = result.nodes.find(n => n.id === "Child/advisor");
    expect(childAdv).not.toBeUndefined();
    expect(childAdv!.directCost).toBe(0.1);
    expect(childAdv!.kind).toBe("advisor");
    expect(childAdv!.parentId).toBe("Child");
    // The snapshot is concerned with emission; consumers fold child advisors into children
  });

  it("sets complete=false when a child cost is unavailable", () => {
    const childFile = path.join(artifactsDir, "Unpriced.jsonl");
    const result = getSessionTreeUsage({
      refs: [
        ref("Unpriced", { parentId: MAIN_AGENT_ID, sessionFile: childFile }),
      ],
      observers: new SessionObserverRegistry(),
      rootSessionFile: rootFile,
      sessionCosts: new WeakMap(),
      mainSessionManager: makeMainSessionManager(1.0, rootFile),
      mainAdvisorCost: 0,
      epoch: 1,
    });
    expect(result.complete).toBe(false);
    expect(result.nodes.find(n => n.id === "Unpriced")?.directCost).toBeUndefined();
  });

  it("dedupes by sessionFile when two refs share the same file", () => {
    const file = path.join(artifactsDir, "Duped.jsonl");
    const result = getSessionTreeUsage({
      refs: [
        ref("First", { parentId: MAIN_AGENT_ID, sessionFile: file, cost: 5.0 }),
        ref("Second", { parentId: MAIN_AGENT_ID, sessionFile: file, cost: 10.0 }),
      ],
      observers: new SessionObserverRegistry(),
      rootSessionFile: rootFile,
      sessionCosts: new WeakMap(),
      mainSessionManager: makeMainSessionManager(1.0, rootFile),
      mainAdvisorCost: 0,
      epoch: 1,
    });
    const children = result.nodes.filter(n => n.kind === "child" && n.parentId === MAIN_AGENT_ID);
    expect(children).toHaveLength(1);
    expect(children[0].directCost).toBe(5.0);
  });
});