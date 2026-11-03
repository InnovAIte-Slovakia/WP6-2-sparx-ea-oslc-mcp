import type { Choices } from '../api'

interface Props {
  choices: Choices & { picked?: string }
  onPick: (option: string) => void
  disabled?: boolean
}

/** The assistant's options as buttons. A pick is sent as the next message and locks the set. */
export default function ChoiceCard({ choices, onPick, disabled }: Props) {
  return (
    <div className="choices">
      {choices.question && <div className="choices-question">{choices.question}</div>}
      <div className="choices-buttons">
        {choices.options.map(option => (
          <button key={option} type="button"
            className={`choice${choices.picked === option ? ' picked' : ''}`}
            disabled={disabled || Boolean(choices.picked)}
            onClick={() => onPick(option)}>
            {choices.picked === option && <i className="ti ti-check" />}
            {option}
          </button>
        ))}
      </div>
    </div>
  )
}
