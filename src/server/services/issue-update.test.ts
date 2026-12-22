import { expect, it } from 'vitest';
import { runInBackground, runIssueUpdateEffects, updateEffectsIdle } from './issue-update';

it('says when the notifications of a write have gone out', async () => {
  const sent: string[] = [];
  const later = (what: string) => async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    sent.push(what);
  };
  const mention =
    '<p><span data-type="mention" data-id="00000000-0000-4000-8000-000000000001">@a</span></p>';
  const before = { description: null, id: 'i1', teamId: 't1' };
  await runIssueUpdateEffects(
    {
      issueActivity: { createMany: async () => undefined },
      notification: {
        autoSubscribeMany: async () => undefined,
        createForIssueAssignments: async () => undefined,
        createForStatusChanges: async () => undefined,
        notifyDescriptionMentions: later('mention'),
      },
      webhook: { dispatchEvents: later('webhook'), isTeamPrivate: async () => false },
    } as never,
    {
      actorId: null,
      changes: [{ after: { ...before, description: mention }, before }] as never,
      orgId: 'o1',
    },
  );
  runInBackground(later('document')());
  expect(sent).toEqual([]);
  await updateEffectsIdle();
  expect(sent.sort()).toEqual(['document', 'mention', 'webhook']);
});
