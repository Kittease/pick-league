import type { ReactNode } from 'react';

/** A centred block in the main area: the history's states without a history, and the 404. */
export function Centered({ children, label }: { children: ReactNode; label: string }) {
  return (
    <section
      aria-label={label}
      className="relative grid min-h-0 flex-1 place-items-center overflow-y-auto p-6"
    >
      <div className="flex max-w-md min-w-0 flex-col items-center gap-3 text-center">
        {children}
      </div>
    </section>
  );
}
