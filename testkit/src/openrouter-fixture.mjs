/** FR-RUNTIME-002/003/005: deterministic provider wire fixture; no live key or inference. */
export class FakeOpenRouterFetch {
  calls = [];
  models = [{ id: "maker/model:free", name: "Example model", context_length: 32768, supported_parameters: [], top_provider: { max_completion_tokens: 4096 } }];
  status = 200;
  completion = 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: [DONE]\n\n';
  imageResult = { data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lZkAAAAASUVORK5CYII=" }] };
  /** Serve paged model metadata, a key-check stub, or configured completion bytes without a network request. */
  fetch = async (url, init = {}) => {
    this.calls.push({ url: String(url), init });
    const endpoint = new URL(url);
    if (endpoint.pathname === "/api/v1/models") {
      const offset = Number(endpoint.searchParams.get("offset") ?? 0);
      const limit = Number(endpoint.searchParams.get("limit") ?? this.models.length);
      return Response.json({ data: this.models.slice(offset, offset + limit), total_count: this.models.length }, { status: this.status });
    }
    if (String(url).endsWith("/key")) return Response.json({ data: {} }, { status: this.status });
    if (endpoint.pathname === "/api/v1/images") return Response.json(this.imageResult, { status: this.status });
    return new Response(this.completion, { status: this.status, headers: { "Content-Type": this.status === 200 ? "text/event-stream" : "application/json" } });
  };
}
