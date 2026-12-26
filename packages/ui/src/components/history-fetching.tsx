import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack } from '@ui-sdk/react/progress';

/** A sync whose games are not in yet: an indeterminate bar with what is being fetched. */
export function Fetching({ label }: { label: string }) {
  return (
    <Progress value={null} className="flex flex-col gap-2 border border-border bg-card p-6">
      <ProgressLabel className="text-center text-sm text-muted-foreground">{label}</ProgressLabel>
      <ProgressTrack className="h-1 w-full overflow-hidden bg-secondary">
        <ProgressIndicator className="h-full w-1/3 bg-primary motion-safe:animate-pulse" />
      </ProgressTrack>
    </Progress>
  );
}
