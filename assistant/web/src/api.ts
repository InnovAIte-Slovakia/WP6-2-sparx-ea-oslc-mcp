// The assistant API (assistant/api). Relative URLs: Vite proxies /api in development, nginx in the image.

export interface HealthReport {
  llmModel: string
  eaModel: string | null
  eaMcpUrl: string
  eaMcp: { reachable: true; readTools: number; writeTools: number } | { reachable: false; error: string }
}

export interface PromptArgument { name: string; description: string; required: boolean }

/** A task prompt from the ea-mcp knowledge base, offered as a starting point. */
export interface PromptInfo {
  name: string
  title: string
  description: string
  kind: string
  arguments: PromptArgument[]
}

/** A change the assistant proposes. It runs only through runAction, and only once. */
export interface Proposal {
  id: string
  tool: string
  arguments: Record<string, unknown>
  summary: string
  signature: string
}

export interface DiagramImage { tool: string; diagram: string | null; mimeType: string; data: string }

export interface Choices { question: string; options: string[] }

/** A card an earlier answer carried: the terminal tool call behind it, and what became of it. */
export interface HistoryCard { call: 'propose_change' | 'ask_options'; arguments: Record<string, unknown>; outcome: string }

export interface HistoryMessage { role: 'user' | 'assistant'; content: string; cards?: HistoryCard[] }

export type FocusKind = 'package' | 'element' | 'diagram'
export interface Focus { kind: FocusKind; id: string; name?: string }

export interface ChatRequest {
  message: string
  history: HistoryMessage[]
  model?: string
  focus?: Focus
}

export interface StreamHandlers {
  onToken: (text: string) => void
  /** Drop the text streamed so far: it was narration before a read. */
  onReset: () => void
  onToolStart: (tool: string) => void
  onImage: (image: DiagramImage) => void
  onProposal: (proposal: Proposal) => void
  onChoices: (choices: Choices) => void
  onDone: () => void
  onError: (message: string) => void
}

/** POST one chat turn and dispatch its text/event-stream (EventSource cannot send a body). */
export async function streamChat(body: ChatRequest, handlers: StreamHandlers, signal?: AbortSignal): Promise<void> {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok || !response.body) {
    handlers.onError(await errorText(response))
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let end: number
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      dispatch(buffer.slice(0, end), handlers)
      buffer = buffer.slice(end + 2)
    }
  }
}

function dispatch(frame: string, h: StreamHandlers): void {
  let event = 'message'
  let data = ''
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data += line.slice(5).trim()
  }
  if (!data) return
  const payload = JSON.parse(data) as Record<string, unknown>
  switch (event) {
    case 'token': h.onToken(String(payload.text ?? '')); break
    case 'reset': h.onReset(); break
    case 'tool_start': h.onToolStart(String(payload.tool ?? '')); break
    case 'image': h.onImage(payload as unknown as DiagramImage); break
    case 'proposal': h.onProposal(payload as unknown as Proposal); break
    case 'choices': h.onChoices(payload as unknown as Choices); break
    case 'done': h.onDone(); break
    case 'error': h.onError(String(payload.message ?? 'The assistant stopped with an error.')); break
  }
}

export interface ActionResult { ok: boolean; result: string }

export async function runAction(proposal: Proposal, model?: string): Promise<ActionResult> {
  const { id, tool, arguments: args, signature } = proposal
  return post<ActionResult>('/api/actions', { id, tool, arguments: args, signature, model })
}

export const fetchHealth = () => get<HealthReport>('/api/health')

export const fetchPrompts = (model?: string) =>
  get<PromptInfo[]>(`/api/prompts${model ? `?model=${encodeURIComponent(model)}` : ''}`)

export const renderPrompt = (name: string, args: Record<string, string>, model?: string) =>
  post<{ text: string }>(`/api/prompts/${encodeURIComponent(name)}`, { arguments: args, model })

async function get<T>(url: string): Promise<T> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(await errorText(response))
  return response.json() as Promise<T>
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(await errorText(response))
  return response.json() as Promise<T>
}

/** FastAPI puts the reason in `detail` — a string, or a list of validation errors. */
async function errorText(response: Response): Promise<string> {
  try {
    const body = await response.json() as { detail?: unknown }
    if (typeof body.detail === 'string') return body.detail
    if (Array.isArray(body.detail)) return body.detail.map(d => (d as { msg?: string }).msg ?? '').join('; ')
  } catch { /* not JSON */ }
  return `${response.status} ${response.statusText}`
}
