/**
 * Gateway-served model attribution: response headers stamp `servedModel` on
 * terminal assistant messages, preferring the jev-router header over the
 * litellm fallback, and never touching `upstreamModel`.
 */
import { describe, expect, it } from "bun:test";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { createUserMessage } from "./helpers";

/** Runs one loop turn over a scripted mock response and returns the assistant message. */
async function run(responses: MockResponse[]) {
	const mock = createMockModel({ id: "mock-model", provider: "mock-provider", responses });
	const context: AgentContext = { systemPrompt: [], messages: [], tools: [] };
	const stream = agentLoop(
		[createUserMessage("hi")],
		context,
		{
			model: mock.model,
			convertToLlm: (messages: AgentMessage[]) =>
				messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
		},
		undefined,
		mock.stream,
	);
	const messages = await stream.result();
	const assistant = messages.find(m => m.role === "assistant");
	if (!assistant || assistant.role !== "assistant") throw new Error("expected an assistant message");
	return assistant;
}

describe("gateway served model stamping", () => {
	it("prefers x-jev-router-selected-model over x-litellm-model-name", async () => {
		const message = await run([
			{
				content: ["ok"],
				responseHeaders: {
					"x-jev-router-selected-model": "cluster/qwen3.8-flash-next-nvfp4",
					"x-litellm-model-name": "auto/chat-cluster",
				},
			},
		]);
		expect(message.servedModel).toBe("cluster/qwen3.8-flash-next-nvfp4");
	});

	it("falls back to x-litellm-model-name when the jev header is absent", async () => {
		const message = await run([
			{ content: ["ok"], responseHeaders: { "x-litellm-model-name": "auto/chat-cluster" } },
		]);
		expect(message.servedModel).toBe("auto/chat-cluster");
	});

	it("leaves servedModel undefined when no gateway header is present", async () => {
		const message = await run([{ content: ["ok"] }]);
		expect(message.servedModel).toBeUndefined();
	});

	it("does not touch a provider-set upstreamModel", async () => {
		const message = await run([
			{
				content: ["ok"],
				upstreamModel: "routed/model-a",
				responseHeaders: { "x-litellm-model-name": "auto/chat" },
			},
		]);
		expect(message.upstreamModel).toBe("routed/model-a");
		expect(message.servedModel).toBe("auto/chat");
	});
});
