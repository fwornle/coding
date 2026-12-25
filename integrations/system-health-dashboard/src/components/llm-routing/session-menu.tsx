import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger } from '@/components/ui/select'
import { cn, localClock, localStamp } from '@/lib/utils'
import { sessionsByAgent, type SessionSummary } from './sessions'

/** The menu's "no session selected" value: Select has no empty one. */
const ALL = 'all'

/**
 * The agent sessions of the call list behind one button: a menu grouped by agent,
 * the last active first. The button names the selected session.
 */
export function SessionMenu({ sessions, value, onChange, dot }: {
  sessions: readonly SessionSummary[]
  /** the selected session's key; '' for all */
  value: string
  onChange: (key: string) => void
  /** the dot colour of a session, the same hue as its rows */
  dot: (key: string) => string
}) {
  const selected = sessions.find((s) => s.key === value)
  return (
    <Select value={value || ALL} onValueChange={(v) => onChange(v === ALL ? '' : v)}>
      <SelectTrigger aria-label="Session" data-testid="decisions-sessions"
        className={cn('h-auto w-auto gap-1.5 rounded-md px-2 py-0.5 text-xs shadow-none', selected ? 'bg-primary text-primary-foreground' : 'hover:bg-muted')}>
        {selected
          ? <span className="whitespace-nowrap"><Dot className={dot(selected.key)} />{selected.label}</span>
          : <span className="whitespace-nowrap">Sessions <span className="opacity-60">{sessions.length}</span></span>}
      </SelectTrigger>
      <SelectContent className="max-h-[min(24rem,var(--radix-select-content-available-height))]">
        <SelectItem value={ALL} className="py-1 text-xs">All sessions</SelectItem>
        {sessionsByAgent(sessions).map((g) => (
          <SelectGroup key={g.agent} data-testid={`decisions-sessions-${g.agent}`}>
            <SelectLabel className="pb-0.5 pt-2 text-[11px] font-medium text-muted-foreground">{g.agent}</SelectLabel>
            {g.sessions.map((s) => (
              <SelectItem key={s.key} value={s.key} className="py-1 text-xs" data-testid="decisions-session"
                title={`${s.label}\n${s.calls} ${s.calls === 1 ? 'call' : 'calls'}, ${localStamp(s.first)} – ${localStamp(s.last)}\n${s.taskId}`}>
                <span className="whitespace-nowrap">
                  <Dot className={dot(s.key)} />{s.label.replace(`${g.agent} · `, '')}
                  <span className="ml-2 text-muted-foreground">{s.calls} {s.calls === 1 ? 'call' : 'calls'} · {localClock(s.last, { seconds: false })}</span>
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  )
}

function Dot({ className }: { className: string }) {
  return <span className={cn('mr-1.5 inline-block h-2 w-2 rounded-full', className)} />
}
