import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { renderPrompt, runAction, streamChat } from '../api'
import type { Focus, PromptInfo } from '../api'
import { historyOf, useChatStore } from '../state'
import type { ChatMessage, ProposalCard as Card } from '../state'
import ChoiceCard from './ChoiceCard'
import DiagramImage from './DiagramImage'
import ProposalCard from './ProposalCard'

interface Props {
  prompts: PromptInfo[]
}

/** What a prompt's arguments can take from the current focus. */
function argumentsFromFocus(prompt: PromptInfo, focus: Focus | null): { args: Record<string, string>; missing: string[] } {
  const args: Record<string, string> = {}
  for (const a of prompt.arguments) {
    if (focus && a.name === focus.kind) args[a.name] = focus.id
  }
  const missing = prompt.arguments.filter(a => !(a.name in args)).map(a => a.name)
  return { args, missing }
}

export default function ChatPanel({ prompts }: Props) {
  const chat = useChatStore()
  const { model, focus } = chat.settings
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  // A state flag updates asynchronously, so two sends in one tick would both pass it; a ref does not.
  const sendingRef = useRef(false)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }) }, [chat.messages])
  useEffect(() => () => abortRef.current?.abort(), [])

  const send = async (override?: string) => {
    const text = (override ?? draft).trim()
    if (!text || sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    setDraft('')
    setNotice(null)
    const history = historyOf(chat.messages)
    chat.append({ role: 'user', content: text })
    chat.append({ role: 'assistant', content: '', streaming: true })
    const controller = new AbortController()
    abortRef.current = controller
    try {
      await streamChat({ message: text, history, model: model || undefined, focus: focus ?? undefined }, {
        onToken: t => chat.patchLast(m => ({ ...m, content: m.content + t })),
        onReset: () => chat.patchLast(m => ({ ...m, content: '' })),
        onToolStart: tool => chat.patchLast(m => ({ ...m, tools: [...(m.tools ?? []), tool] })),
        onImage: image => chat.patchLast(m => ({ ...m, images: [...(m.images ?? []), image] })),
        onProposal: proposal => chat.patchLast(m => ({
          ...m, proposals: [...(m.proposals ?? []), { proposal, status: 'pending' }],
        })),
        onChoices: choices => chat.patchLast(m => ({ ...m, choices })),
        onDone: () => chat.patchLast(m => ({ ...m, streaming: false })),
        onError: message => chat.patchLast(m => ({ ...m, streaming: false, content: m.content || `⚠ ${message}` })),
      }, controller.signal)
    } catch (error) {
      // A dropped connection or the Stop button rejects the fetch instead of calling onError.
      const stopped = (error as { name?: string }).name === 'AbortError'
      chat.patchLast(m => ({
        ...m, streaming: false,
        content: m.content || (stopped ? '⏹ Stopped.' : `⚠ ${error instanceof Error ? error.message : String(error)}`),
      }))
    } finally {
      chat.patchLast(m => (m.streaming ? { ...m, streaming: false } : m))
      sendingRef.current = false
      abortRef.current = null
      setSending(false)
    }
  }

  const approve = async (card: Card) => {
    chat.patchProposal(card.proposal.id, { status: 'running' })
    try {
      const { ok, result } = await runAction(card.proposal, model || undefined)
      chat.patchProposal(card.proposal.id, { status: ok ? 'applied' : 'failed', result })
    } catch (error) {
      chat.patchProposal(card.proposal.id, { status: 'failed', result: error instanceof Error ? error.message : String(error) })
    }
  }

  const pickChoice = (option: string) => {
    chat.patchLast(m => (m.choices ? { ...m, choices: { ...m.choices, picked: option } } : m))
    void send(option)
  }

  /** A prompt whose arguments the focus fills is sent; one that needs more goes to the composer. */
  const startFrom = async (prompt: PromptInfo) => {
    const { args, missing } = argumentsFromFocus(prompt, focus)
    try {
      const { text } = await renderPrompt(prompt.name, args, model || undefined)
      if (missing.length) {
        setDraft(text)
        setNotice(`Complete the prompt (${missing.join(', ')}), then send it.`)
      } else {
        void send(text)
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <section className="chat">
      <div className="chat-scroll" ref={scrollRef}>
        {chat.messages.length === 0 ? (
          <div className="chat-empty">
            <i className="ti ti-message-chatbot" />
            <p>Ask about the model, or start from one of these:</p>
            <Starters prompts={prompts} focus={focus} disabled={sending} onPick={p => void startFrom(p)} />
          </div>
        ) : (
          chat.messages.map((m, i) => (
            <Bubble key={i} message={m} busy={sending} last={i === chat.messages.length - 1}
              onApprove={approve} onDismiss={card => chat.patchProposal(card.proposal.id, { status: 'dismissed' })}
              onPick={pickChoice} />
          ))
        )}
      </div>

      {chat.messages.length > 0 && !draft.trim() && (
        <div className="chat-starters">
          <Starters prompts={prompts} focus={focus} disabled={sending} onPick={p => void startFrom(p)} />
        </div>
      )}
      {notice && <div className="chat-notice"><i className="ti ti-info-circle" />{notice}</div>}

      <div className="chat-input">
        <textarea value={draft} rows={draft.includes('\n') ? 6 : 2} disabled={sending}
          placeholder="Ask the assistant…"
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send() } }} />
        {sending ? (
          <button className="btn" title="Stop this answer" onClick={() => abortRef.current?.abort()}>
            <i className="ti ti-player-stop" />
          </button>
        ) : (
          <button className="btn primary" title="Send" disabled={!draft.trim()} onClick={() => void send()}>
            <i className="ti ti-send" />
          </button>
        )}
        {chat.messages.length > 0 && !sending && (
          <button className="btn" title="Start a new conversation" onClick={chat.clear}>
            <i className="ti ti-eraser" />
          </button>
        )}
      </div>
    </section>
  )
}

function Starters({ prompts, focus, disabled, onPick }: {
  prompts: PromptInfo[]
  focus: Focus | null
  disabled: boolean
  onPick: (prompt: PromptInfo) => void
}) {
  if (!prompts.length) return null
  return (
    <div className="starters">
      {prompts.map(p => {
        const { missing } = argumentsFromFocus(p, focus)
        const blocked = p.arguments.filter(a => a.required && missing.includes(a.name)).map(a => a.name)
        return (
          <button key={p.name} type="button" className="starter" disabled={disabled || blocked.length > 0}
            title={blocked.length ? `Set the focus to a ${blocked.join(', ')} first` : p.description}
            onClick={() => onPick(p)}>
            <i className="ti ti-sparkles" />{p.title}
          </button>
        )
      })}
    </div>
  )
}

function Bubble({ message: m, busy, last, onApprove, onDismiss, onPick }: {
  message: ChatMessage
  busy: boolean
  last: boolean
  onApprove: (card: Card) => Promise<void>
  onDismiss: (card: Card) => void
  onPick: (option: string) => void
}) {
  return (
    <div className={`message ${m.role}`}>
      {m.tools && m.tools.length > 0 && (
        <div className="tools">
          {[...new Set(m.tools)].map(t => <span key={t} className="tool"><i className="ti ti-tool" />{t}</span>)}
        </div>
      )}
      {m.images?.map((image, i) => <DiagramImage key={i} image={image} />)}
      {m.imagesDropped ? <div className="dropped">{m.imagesDropped} diagram image(s) not kept after reload.</div> : null}
      {(m.content || m.streaming) && (
        <div className="bubble">
          {m.role === 'assistant'
            ? <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown></div>
            : m.content}
          {/* Visible for the whole turn: tool calls and reasoning stream no text and would read as a freeze. */}
          {m.streaming && <span className="typing"><i className="ti ti-loader-2 spin" /></span>}
        </div>
      )}
      {m.proposals?.map(card => (
        <ProposalCard key={card.proposal.id} card={card} onApprove={onApprove} onDismiss={onDismiss} />
      ))}
      {m.choices && <ChoiceCard choices={m.choices} onPick={onPick} disabled={busy || !last} />}
    </div>
  )
}
