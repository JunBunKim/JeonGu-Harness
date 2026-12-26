/** What tells a project from others with its name. It wraps, so it is never cut off. */
export function JeonGuProjectPlace({ place }: { readonly place: string | undefined }) {
  if (!place) return null;
  return (
    <span className="block text-2xs font-normal wrap-anywhere text-muted-foreground">{place}</span>
  );
}
