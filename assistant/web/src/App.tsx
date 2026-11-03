import { useEffect, useState } from 'react'
import { fetchHealth, fetchPrompts } from './api'
import type { Focus, FocusKind, HealthReport, PromptInfo } from './api'
import ChatPanel from './components/ChatPanel'
import { useChatStore } from './state'

const KIND: Record<string, FocusKind> = { pk: 'package', el: 'element', dg: 'diagram' }
const IDENTIFIER = /^(pk|el|dg)_\{[0-9A-Fa-f-]{36}\}$/

/** "dg_{…}" → a diagram focus; anything else is not an identifier the assistant can use. */
function parseFocus(text: string): Focus | null {
  const id = text.trim()
  const match = IDENTIFIER.exec(id)
  return match ? { kind: KIND[match[1]!]!, id } : null
}

export default function App() {
  const chat = useChatStore()
  const { model, focus } = chat.settings
  const [health, setHealth] = useState<HealthReport | null>(null)
  const [prompts, setPrompts] = useState<PromptInfo[]>([])
  const [focusText, setFocusText] = useState(focus?.id ?? '')

  useEffect(() => {
    fetchHealth().then(setHealth).catch(() => setHealth(null))
  }, [])

  // The starting points come from the ea-mcp knowledge base; without it the chat still works.
  useEffect(() => {
    fetchPrompts(model || undefined).then(setPrompts).catch(() => setPrompts([]))
  }, [model])

  const focusValid = !focusText.trim() || parseFocus(focusText) !== null
  const reachable = health?.eaMcp.reachable === true

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><i className="ti ti-topology-star-3" /> EA Modelling Assistant</div>
        <label className="field">
          <span>Model</span>
          <input value={model} placeholder={health?.eaModel ?? 'PCS model'} spellCheck={false}
            onChange={e => chat.setSettings({ model: e.target.value.trim() })} />
        </label>
        <label className={`field wide${focusValid ? '' : ' invalid'}`}>
          <span>Focus</span>
          <input value={focusText} placeholder="dg_{…}, pk_{…} or el_{…}" spellCheck={false}
            onChange={e => {
              setFocusText(e.target.value)
              const parsed = parseFocus(e.target.value)
              if (parsed || !e.target.value.trim()) chat.setSettings({ focus: parsed })
            }} />
          {focus && <span className="focus-kind">{focus.kind}</span>}
        </label>
        <div className="spacer" />
        <div className="status" title={health?.eaMcp.reachable === false ? health.eaMcp.error : health?.eaMcpUrl}>
          <span className={`dot ${health === null ? 'unknown' : reachable ? 'ok' : 'err'}`} />
          {health === null ? 'Checking…' : reachable ? `ea-mcp · ${health.llmModel}` : 'ea-mcp unreachable'}
        </div>
      </header>
      <main>
        <ChatPanel prompts={prompts} />
      </main>
    </div>
  )
}
