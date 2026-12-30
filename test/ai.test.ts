import { afterEach, describe, expect, it, vi } from "vitest";
import { aiCreate, aiStream } from "../src/worker/ai";

function mockFetch(body: string, stream = false) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const resBody = stream ? ReadableStream.from([new TextEncoder().encode(body)]) : body;
    return new Response(resBody, { status: 200, headers: { "content-type": stream ? "text/event-stream" : "application/json" } });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ai", () => {
  it("maps messages, images, tools, and json_schema to the OpenAI-compatible request", async () => {
    const calls = mockFetch(
      JSON.stringify({
        model: "deepseek-fast-latest",
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 } },
      }),
    );
    const out = await aiCreate(
      { MORPH_API_KEY: "test-key" },
      {
        max_tokens: 100,
        system: "be brief",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "what is this?" },
              { type: "image", mediaType: "image/jpeg", data: "abc" },
            ],
          },
        ],
        tools: [{ name: "log_meal", description: "log", parameters: { type: "object" } }],
        json_schema: { name: "result", schema: { type: "object" } },
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.morphllm.com/v1/chat/completions");
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.model).toBe("deepseek-fast-latest");
    expect(body.messages[0]).toEqual({ role: "system", content: "be brief" });
    expect(body.messages[1].content[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/jpeg;base64,abc" },
    });
    expect(body.tools[0].function).toMatchObject({ name: "log_meal", parameters: { type: "object" } });
    expect(body.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "result", strict: true } });
    expect(out.text).toBe('{"ok":true}');
    expect(out.usage).toEqual({ inputTokens: 10, cachedTokens: 2, outputTokens: 4 });
  });

  it("streams text and assembles fragmented tool-call arguments", async () => {
    const sse = [
      `data: ${JSON.stringify({ model: "deepseek-fast-latest", choices: [{ delta: { content: "Hi" } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "log_weight", arguments: '{"pounds":' } }] } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "180}" } }] } }] })}`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } })}`,
      "data: [DONE]",
      "",
    ].join("\n\n");
    mockFetch(sse, true);

    const stream = aiStream({ MORPH_API_KEY: "test-key" }, { max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    const events = [];
    for await (const event of stream) events.push(event);

    expect(events).toEqual([
      { type: "text", text: "Hi" },
      { type: "tool_start", id: "call_1", name: "log_weight" },
    ]);
    expect(await stream.final()).toEqual({
      text: "Hi",
      toolCalls: [{ id: "call_1", name: "log_weight", arguments: '{"pounds":180}' }],
      usage: { inputTokens: 5, cachedTokens: 0, outputTokens: 7 },
    });
  });
});
