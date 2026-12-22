/** The page explaining why the workspace at `urlKey` won't open for the signed-in visitor. */
export function noAccessPath(urlKey: string): string {
  return `/no-access?${new URLSearchParams({ workspace: urlKey }).toString()}`;
}
