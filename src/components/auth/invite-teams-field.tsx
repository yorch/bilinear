import { useId } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { TOUCH_ROW } from '@/lib/utils';

/** Which teams an invited person joins. Renders nothing in a workspace without teams. */
export function InviteTeamsField({
  hint,
  label,
  onChange,
  teams,
  value,
}: {
  hint?: string;
  label: string;
  onChange: (teamIds: string[]) => void;
  teams: ReadonlyArray<{ id: string; name: string }>;
  value: readonly string[];
}) {
  const baseId = useId();
  if (teams.length === 0) {
    return null;
  }
  return (
    <fieldset className="flex w-full min-w-0 flex-col gap-1.5">
      <legend className="mb-1.5 text-sm font-medium text-foreground-secondary">{label}</legend>
      <div className="flex max-h-40 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
        {teams.map(team => (
          <label
            className={`flex min-w-0 items-center gap-2 text-sm text-foreground ${TOUCH_ROW}`}
            htmlFor={`${baseId}-${team.id}`}
            key={team.id}
          >
            <Checkbox
              checked={value.includes(team.id)}
              id={`${baseId}-${team.id}`}
              onChange={e =>
                onChange(
                  e.target.checked ? [...value, team.id] : value.filter(id => id !== team.id),
                )
              }
            />
            <span className="truncate">{team.name}</span>
          </label>
        ))}
      </div>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </fieldset>
  );
}
