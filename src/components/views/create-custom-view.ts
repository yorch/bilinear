import type { SaveViewInput } from '@/components/views/save-view-modal';
import { gqlMutate } from '@/lib/graphql';

const CUSTOM_VIEW_CREATE_MUTATION = `
  mutation CustomViewCreate($input: CustomViewCreateInput!) {
    customViewCreate(input: $input) {
      success
      lastSyncId
      customView { id name }
    }
  }
`;

/** Save a view for `teamId` and return its id. Throws when the server refuses, for `SaveViewModal` to show. */
export async function createCustomView(
  input: SaveViewInput,
  teamId: string | null,
): Promise<string | undefined> {
  const data = await gqlMutate(CUSTOM_VIEW_CREATE_MUTATION, { input: { ...input, teamId } });
  return (data as { customViewCreate?: { customView?: { id?: string } } }).customViewCreate
    ?.customView?.id;
}
