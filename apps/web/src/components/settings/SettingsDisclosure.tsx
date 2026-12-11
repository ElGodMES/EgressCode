import { type ReactNode, useState } from "react";

import { useSettingsSearchTarget, useSettingsSearchTargetId } from "./settingsLayout";

export function SettingsDisclosure({
  id,
  title,
  active = false,
  mountOnOpen = false,
  matchesTarget,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly active?: boolean;
  readonly mountOnOpen?: boolean;
  readonly matchesTarget?: (id: string) => boolean;
  readonly children: ReactNode;
}) {
  const target = useSettingsSearchTargetId();
  const requested = target !== null && (target === id || matchesTarget?.(target) === true);
  const [open, setOpen] = useState(active || requested);
  const [previous, setPrevious] = useState({ active, target });
  if (previous.active !== active || previous.target !== target) {
    setPrevious({ active, target });
    if ((active && !previous.active) || requested) setOpen(true);
  }
  const targetRef = useSettingsSearchTarget<HTMLDetailsElement>(id);

  return (
    <details
      id={id}
      ref={targetRef}
      tabIndex={-1}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="rounded-lg border border-border/60"
    >
      <summary className="cursor-pointer px-4 py-3 text-sm font-medium">{title}</summary>
      {!mountOnOpen || open ? (
        <div className="flex min-w-0 flex-col gap-8 border-t border-border/60 py-4">{children}</div>
      ) : null}
    </details>
  );
}
