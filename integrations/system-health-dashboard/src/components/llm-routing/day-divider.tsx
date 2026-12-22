import { cn, dayLabel } from '@/lib/utils'

/**
 * A table row marking where a new local day starts in a time-ordered list:
 * `Today · Dec 22`, `Yesterday · Dec 21`, `Sat · Dec 20`. The rows under it
 * still carry their own date, so a row read on its own is never ambiguous.
 */
export function DayDivider({ ts, colSpan, className }: { ts: string; colSpan: number; className?: string }) {
  return (
    <tr data-testid="day-divider" aria-hidden="true">
      <td colSpan={colSpan} className={cn('pt-3 pb-1 text-[11px] font-medium text-muted-foreground border-b border-border/50', className)}>
        {dayLabel(ts)}
      </td>
    </tr>
  )
}
