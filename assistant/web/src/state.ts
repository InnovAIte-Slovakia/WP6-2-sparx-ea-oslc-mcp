// Client-held state. The API is stateless — every turn sends the recent history — so the
// conversation lives here, one per EA model, and survives a reload through localStorage.
// Diagram images are kept only in memory: a few of them would exhaust the storage quota.
import { useCallback, useSyncExternalStore } from 'react'
import type { Choices, DiagramImage, Focus, HistoryCard, HistoryMessage, Proposal } from './api'

export interface ProposalCard {
  proposal: Proposal
  status: 'pending' | 'running' | 'applied' | 'dismissed' | 'failed'
  /** What ea-mcp answered when it ran, or why it did not. */
  result?: string
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  streaming?: boolean
  tools?: string[]
  images?: DiagramImage[]
  /** Images that were shown before a reload and are no longer held. */
  imagesDropped?: number
  proposals?: ProposalCard[]
  choices?: Choices & { picked?: string }
}

export interface Settings { model: string; focus: Focus | null }

const MESSAGES_KEY = 'ea-assistant.messages.v1'
const SETTINGS_KEY = 'ea-assistant.settings.v1'
const MAX_KEPT = 60

interface Store { settings: Settings; byModel: Record<string, ChatMessage[]> }

let state: Store = {
  settings: read<Settings>(SETTINGS_KEY, { model: '', focus: null }),
  byModel: read<Record<string, ChatMessage[]>>(MESSAGES_KEY, {}),
}
const listeners = new Set<() => void>()

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) as T : fallback
  } catch {
    return fallback
  }
}

function write(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* quota or privacy mode */ }
}

function withoutImages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map(({ images, ...m }) =>
    images?.length ? { ...m, imagesDropped: (m.imagesDropped ?? 0) + images.length } : m)
}

function commit(next: Partial<Store>): void {
  state = { ...state, ...next }
  if (next.settings) write(SETTINGS_KEY, state.settings)
  if (next.byModel) {
    write(MESSAGES_KEY, Object.fromEntries(
      Object.entries(state.byModel).map(([model, messages]) => [model, withoutImages(messages)])))
  }
  listeners.forEach(listener => listener())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setMessages(model: string, messages: ChatMessage[]): void {
  commit({ byModel: { ...state.byModel, [model]: messages.slice(-MAX_KEPT) } })
}

/** Marks what the application reports, as opposed to what the user or the assistant wrote. */
export const CARD_RESULTS_HEADING = '[Card results, reported by the application]'

/**
 * The conversation as the model should see it.
 *
 * An answer's cards go with it as the calls that made them, each answered by what became of it —
 * above all an applied change's result, which carries the identifiers of what it created. Sent as
 * text, both halves were imitated: outcomes appended to the answer taught the model to write
 * "(applied ea_create_element …)" lines for changes it never proposed, and answers reduced to
 * "I proposed 14 cards" taught it that writing the sentence makes the cards (eight answers in
 * nineteen, none with a call behind).
 *
 * An answer without cards is followed by the application's report that it had none, so such a
 * sentence never stands unanswered.
 */
export function historyOf(messages: ChatMessage[]): HistoryMessage[] {
  return messages.flatMap((m): HistoryMessage[] => {
    if (m.role === 'user') return m.content ? [{ role: 'user', content: m.content }] : []
    const cards = cardsOf(m)
    if (cards.length) return [{ role: 'assistant', content: m.content, cards }]
    if (!m.content) return []
    return [
      { role: 'assistant', content: m.content },
      { role: 'user', content: `${CARD_RESULTS_HEADING}\n- None: that answer offered no cards, so nothing was proposed or changed.` },
    ]
  })
}

function cardsOf(m: ChatMessage): HistoryCard[] {
  const cards: HistoryCard[] = (m.proposals ?? []).map(({ proposal, status, result }) => ({
    call: 'propose_change',
    arguments: { tool: proposal.tool, arguments: proposal.arguments, summary: proposal.summary },
    outcome: outcomeOf(status, result),
  }))
  if (m.choices) {
    cards.push({
      call: 'ask_options',
      arguments: { question: m.choices.question, options: m.choices.options },
      outcome: m.choices.picked ? `The user picked: ${m.choices.picked}` : 'Shown as buttons; none picked.',
    })
  }
  return cards
}

function outcomeOf(status: ProposalCard['status'], result: string | undefined): string {
  switch (status) {
    case 'applied': return `APPLIED. Result: ${(result ?? '').slice(0, 800)}`
    case 'failed': return `FAILED. Error: ${(result ?? '').slice(0, 400)}`
    case 'dismissed': return 'DISMISSED by the user.'
    default: return 'NOT DECIDED yet.'
  }
}

export interface ChatStore {
  settings: Settings
  messages: ChatMessage[]
  setSettings: (patch: Partial<Settings>) => void
  append: (message: ChatMessage) => void
  /** Change the last assistant message — the one being streamed. */
  patchLast: (patch: (m: ChatMessage) => ChatMessage) => void
  patchProposal: (id: string, patch: Partial<ProposalCard>) => void
  clear: () => void
}

export function useChatStore(): ChatStore {
  const snapshot = useSyncExternalStore(subscribe, () => state)
  const model = snapshot.settings.model
  const messages = snapshot.byModel[model] ?? []

  return {
    settings: snapshot.settings,
    messages,
    setSettings: useCallback((patch: Partial<Settings>) => commit({ settings: { ...state.settings, ...patch } }), []),
    append: useCallback((message: ChatMessage) => setMessages(model, [...(state.byModel[model] ?? []), message]), [model]),
    patchLast: useCallback((patch: (m: ChatMessage) => ChatMessage) => {
      const current = state.byModel[model] ?? []
      const index = current.findLastIndex(m => m.role === 'assistant')
      if (index < 0) return
      setMessages(model, current.map((m, i) => (i === index ? patch(m) : m)))
    }, [model]),
    patchProposal: useCallback((id: string, patch: Partial<ProposalCard>) => {
      const current = state.byModel[model] ?? []
      setMessages(model, current.map(m => (m.proposals?.some(c => c.proposal.id === id)
        ? { ...m, proposals: m.proposals.map(c => (c.proposal.id === id ? { ...c, ...patch } : c)) }
        : m)))
    }, [model]),
    clear: useCallback(() => setMessages(model, []), [model]),
  }
}
