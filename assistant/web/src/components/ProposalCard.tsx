import { useState } from 'react'
import type { ProposalCard as Card } from '../state'

interface Props {
  card: Card
  onApprove: (card: Card) => Promise<void>
  onDismiss: (card: Card) => void
}

/** "ea_create_package" → "Create package" */
const label = (tool: string) => {
  const words = tool.replace(/^ea_(db_)?/, '').split('_')
  return [words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1), ...words.slice(1)].join(' ')
}

const preview = (value: unknown): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 160 ? `${text.slice(0, 157)}…` : text
}

/** A change the assistant proposes. Nothing runs until the user approves it. */
export default function ProposalCard({ card, onApprove, onDismiss }: Props) {
  const [showResult, setShowResult] = useState(false)
  const { proposal, status, result } = card

  return (
    <div className={`proposal ${status}`} data-proposal-id={proposal.id}>
      <div className="proposal-head">
        <i className="ti ti-pencil-check" />
        <span className="proposal-title">{label(proposal.tool)}</span>
        <code className="proposal-tool">{proposal.tool}</code>
      </div>
      {proposal.summary && <div className="proposal-summary">{proposal.summary}</div>}
      <dl className="proposal-args">
        {Object.entries(proposal.arguments).map(([key, value]) => (
          <div key={key}><dt>{key}</dt><dd>{preview(value)}</dd></div>
        ))}
      </dl>

      {status === 'pending' && (
        <div className="proposal-buttons">
          <button className="btn primary" onClick={() => void onApprove(card)}>
            <i className="ti ti-check" />Approve and apply
          </button>
          <button className="btn" onClick={() => onDismiss(card)}>Dismiss</button>
        </div>
      )}
      {status === 'running' && <div className="proposal-state"><i className="ti ti-loader-2 spin" /> Applying…</div>}
      {status === 'dismissed' && <div className="proposal-state muted"><i className="ti ti-x" /> Dismissed.</div>}
      {(status === 'applied' || status === 'failed') && (
        <div className={`proposal-state ${status === 'applied' ? 'ok' : 'err'}`}>
          <i className={`ti ${status === 'applied' ? 'ti-circle-check' : 'ti-alert-triangle'}`} />
          {status === 'applied' ? 'Applied to the model.' : 'Not applied.'}
          {result && (
            <button className="link" onClick={() => setShowResult(s => !s)}>
              {showResult ? 'Hide details' : 'Details'}
            </button>
          )}
        </div>
      )}
      {showResult && result && <pre className="proposal-result">{result}</pre>}
    </div>
  )
}
