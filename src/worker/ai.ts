// Every AI call in skcal goes through here, served by DeepSeek Fast through
// Morph's OpenAI-compatible API.
//
// `deepseek-fast-latest` tracks Morph's fastest DeepSeek deployment. It
// supports vision, tool calls, and JSON-schema structured output. Reasoning
// tokens come back in `reasoning_content` and are ignored here: the model
// thinks silently and only its answer streams to the client.

export const AI_MODEL = "deepseek-fast-latest";
const AI_BASE_URL = "https://api.morphllm.com/v1";

/** The Worker bindings these helpers read. */
export interface AiEnv {
  MORPH_API_KEY?: string;
}

export type AiTextPart = { type: "text"; text: string };
export type AiImagePart = { type: "image"; mediaType: string; data: string };
export type AiContentPart = AiTextPart | AiImagePart;
export type AiContent = string | AiContentPart[];

export type AiTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
};

export type AiToolCall = { id: string; name: string; arguments: string };

export type AiMessage =
  | { role: "user" | "assistant"; content: AiContent; toolCalls?: AiToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export type AiUsage = { inputTokens: number; cachedTokens: number; outputTokens: number };

export type AiCompletion = { text: string; toolCalls: AiToolCall[]; usage: AiUsage };

export type AiCreateParams = {
  max_tokens: number;
  system?: string;
  messages: AiMessage[];
  tools?: AiTool[];
  /** Ask for JSON matching this schema; the model returns it as text. */
  json_schema?: { name: string; schema: Record<string, unknown> };
};

export type AiStreamEvent = { type: "text"; text: string } | { type: "tool_start"; id: string; name: string };

type WirePart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type WireToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type WireMessage =
  | { role: "system"; content: string }
  | { role: "user" | "assistant"; content: string | WirePart[]; tool_calls?: WireToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

type WireUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
};
type WireToolCallDelta = { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } };
type WireCompletion = {
  model?: string;
  choices?: { message?: { content?: string | null; tool_calls?: WireToolCall[] }; finish_reason?: string | null }[];
  usage?: WireUsage;
};
type WireChunk = {
  model?: string;
  choices?: { delta?: { content?: string | null; tool_calls?: WireToolCallDelta[] }; finish_reason?: string | null }[];
  usage?: WireUsage | null;
};

function wireContent(content: AiContent): string | WirePart[] {
  if (typeof content === "string") return content;
  return content.map((part) =>
    part.type === "text"
      ? { type: "text" as const, text: part.text }
      : { type: "image_url" as const, image_url: { url: `data:${part.mediaType};base64,${part.data}` } },
  );
}

function wireMessage(m: AiMessage): WireMessage {
  if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
  return {
    role: m.role,
    content: wireContent(m.content),
    ...(m.toolCalls?.length
      ? {
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name, arguments: tc.arguments },
          })),
        }
      : {}),
  };
}

function buildBody(params: AiCreateParams, stream: boolean) {
  const messages: WireMessage[] = [];
  if (params.system) messages.push({ role: "system", content: params.system });
  for (const m of params.messages) messages.push(wireMessage(m));
  return {
    model: AI_MODEL,
    max_tokens: params.max_tokens,
    messages,
    ...(params.tools?.length
      ? {
          tools: params.tools.map((t) => ({
            type: "function" as const,
            function: { name: t.name, description: t.description, parameters: t.parameters, ...(t.strict ? { strict: true } : {}) },
          })),
        }
      : {}),
    ...(params.json_schema
      ? {
          response_format: {
            type: "json_schema" as const,
            json_schema: { name: params.json_schema.name, strict: true, schema: params.json_schema.schema },
          },
        }
      : {}),
    ...(stream ? { stream: true } : {}),
  };
}

function requestHeaders(env: AiEnv): Record<string, string> {
  return { authorization: `Bearer ${env.MORPH_API_KEY ?? ""}`, "content-type": "application/json" };
}

async function ensureOk(res: Response): Promise<void> {
  if (res.ok) return;
  const detail = await res.text().catch(() => "");
  throw new Error(`deepseek request failed (${res.status}): ${detail.slice(0, 500)}`);
}

function readUsage(u: WireUsage | null | undefined): AiUsage {
  return {
    inputTokens: u?.prompt_tokens ?? 0,
    cachedTokens: u?.prompt_tokens_details?.cached_tokens ?? 0,
    outputTokens: u?.completion_tokens ?? 0,
  };
}

/** One log line per call so Workers Logs shows the model, tokens and latency. */
function logAiUsage(label: string, model: string, u: AiUsage, startedAt: number) {
  console.log(
    `ai ${label} model=${model} in=${u.inputTokens} cached=${u.cachedTokens} out=${u.outputTokens} ms=${Date.now() - startedAt}`,
  );
}

function toolCallFromWire(tc: WireToolCall): AiToolCall {
  return { id: tc.id, name: tc.function?.name ?? "", arguments: tc.function?.arguments ?? "" };
}

export async function aiCreate(env: AiEnv, params: AiCreateParams, label = "create"): Promise<AiCompletion> {
  const startedAt = Date.now();
  const res = await fetch(`${AI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: requestHeaders(env),
    body: JSON.stringify(buildBody(params, false)),
  });
  await ensureOk(res);
  const json = (await res.json()) as WireCompletion;
  const message = json.choices?.[0]?.message;
  const usage = readUsage(json.usage);
  const model = json.model ?? AI_MODEL;
  logAiUsage(label, model, usage, startedAt);
  return {
    text: typeof message?.content === "string" ? message.content : "",
    toolCalls: (message?.tool_calls ?? []).map(toolCallFromWire),
    usage,
  };
}

export function aiStream(env: AiEnv, params: AiCreateParams, label = "stream") {
  const controller = new AbortController();
  const startedAt = Date.now();
  let result: AiCompletion | null = null;
  let failure: unknown = null;

  async function* events(): AsyncGenerator<AiStreamEvent, void> {
    try {
      const res = await fetch(`${AI_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: requestHeaders(env),
        body: JSON.stringify(buildBody(params, true)),
        signal: controller.signal,
      });
      await ensureOk(res);
      if (!res.body) throw new Error("deepseek stream returned no body");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let text = "";
      let model = AI_MODEL;
      let usage: AiUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
      const calls = new Map<number, { id: string; name: string; arguments: string; announced: boolean }>();

      const handleChunk = (chunk: WireChunk): AiStreamEvent[] => {
        const out: AiStreamEvent[] = [];
        if (chunk.model) model = chunk.model;
        if (chunk.usage) usage = readUsage(chunk.usage);
        const delta = chunk.choices?.[0]?.delta;
        if (typeof delta?.content === "string" && delta.content) {
          text += delta.content;
          out.push({ type: "text", text: delta.content });
        }
        for (const tc of delta?.tool_calls ?? []) {
          const index = tc.index ?? 0;
          let call = calls.get(index);
          if (!call) {
            call = { id: tc.id ?? `call_${index}`, name: "", arguments: "", announced: false };
            calls.set(index, call);
          }
          if (tc.id) call.id = tc.id;
          if (tc.function?.name && !call.name) call.name = tc.function.name;
          if (tc.function?.arguments) call.arguments += tc.function.arguments;
          if (!call.announced && call.name) {
            call.announced = true;
            out.push({ type: "tool_start", id: call.id, name: call.name });
          }
        }
        return out;
      };

      const handleLine = (line: string): AiStreamEvent[] => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return [];
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") return [];
        try {
          return handleChunk(JSON.parse(data) as WireChunk);
        } catch {
          return [];
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          for (const event of handleLine(line)) yield event;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const event of handleLine(buffer)) yield event;
      }

      const toolCalls = [...calls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, c]) => ({ id: c.id, name: c.name, arguments: c.arguments }));
      result = { text, toolCalls, usage };
      logAiUsage(label, model, usage, startedAt);
    } catch (e) {
      failure = e;
      throw e;
    }
  }

  return {
    [Symbol.asyncIterator]: () => events(),
    async final(): Promise<AiCompletion> {
      if (result) return result;
      if (failure) throw failure;
      throw new Error("stream has not finished");
    },
    abort() {
      controller.abort();
    },
  };
}
