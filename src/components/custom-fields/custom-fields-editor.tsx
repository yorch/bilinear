'use client';

import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';
import { SectionHeader } from '@/components/shared/section-header';
import { useTranslations } from '@/hooks/use-translations';
import type { DBCustomFieldValue } from '@/lib/db';
import { gqlMutate } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { getErrorMessage } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';
import { CustomFieldValueInput } from './custom-field-value-input';

const VALUES_SET_MUTATION = `
  mutation CustomFieldValuesSet($issueId: ID!, $values: [CustomFieldValueInput!]!) {
    customFieldValuesSet(issueId: $issueId, values: $values) {
      success
      lastSyncId
      values {
        id issueId definitionId value createdAt updatedAt
      }
    }
  }
`;

export const CustomFieldsEditor = observer(
  ({ issueId, teamId }: { issueId: string; teamId: string }) => {
    const t = useTranslations();
    const { customFieldStore } = useStore();
    const definitions = customFieldStore.findDefinitionsByTeamId(teamId);
    // What the user picked but the server has not confirmed. Shown instead of
    // the store row, so a control doesn't snap back while the write is in flight
    // and a second multi-select click builds on the first one.
    const [pending, setPending] = useState<ReadonlyMap<string, { value: unknown }>>(new Map());
    // Writes go out one at a time: in parallel, an older one could land last.
    const queueRef = useRef<Promise<void>>(Promise.resolve());

    if (definitions.length === 0) {
      return null;
    }

    const handleSave = (definitionId: string, value: unknown) => {
      const entry = { value };
      setPending(prev => new Map(prev).set(definitionId, entry));
      queueRef.current = queueRef.current.then(async () => {
        try {
          // gqlMutate throws on a GraphQL-level rejection (a required-field or
          // option-validation error, FORBIDDEN); plain gql() resolved with
          // `errors` set and the value was discarded with no feedback at all.
          const data = await gqlMutate(VALUES_SET_MUTATION, {
            issueId,
            values: [{ definitionId, value }],
          });
          const values = (data as { customFieldValuesSet?: { values: DBCustomFieldValue[] } })
            .customFieldValuesSet?.values;
          if (values) {
            // The issue's whole set, the same shape the sync echo carries.
            customFieldStore.applyValueSyncAction('U', issueId, { customFieldValues: values });
          }
        } catch (err) {
          toast.error(getErrorMessage(err, t('customFields.saveFailed')));
        } finally {
          // Unless a newer edit of the same field is still waiting.
          setPending(prev => {
            if (prev.get(definitionId) !== entry) {
              return prev;
            }
            const next = new Map(prev);
            next.delete(definitionId);
            return next;
          });
        }
      });
    };

    return (
      <div>
        <div className="mb-2">
          <SectionHeader title={t('customFields.title')} />
        </div>
        <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          {definitions.map(def => {
            const unsaved = pending.get(def.id);
            return (
              <ValueRow
                currentValue={
                  unsaved ? unsaved.value : customFieldStore.findValue(issueId, def.id)?.value
                }
                definitionId={def.id}
                issueId={issueId}
                key={def.id}
                label={def.name}
                onSave={v => handleSave(def.id, v)}
                required={def.required}
                type={def.type}
              />
            );
          })}
        </div>
      </div>
    );
  },
);

const ValueRow = observer(
  ({
    label,
    required,
    definitionId,
    issueId,
    type,
    currentValue,
    onSave,
  }: {
    label: string;
    required: boolean;
    definitionId: string;
    issueId: string;
    type: string;
    currentValue: unknown;
    onSave: (value: unknown) => void;
  }) => {
    const { customFieldStore } = useStore();
    const def = customFieldStore.findDefinitionById(definitionId);
    if (!def) {
      return null;
    }
    // Unused locals kept so caller API stays obvious; referenced via def below.
    void issueId;
    void type;
    return (
      <>
        <span className="text-muted-foreground">
          {label}
          {required && <span className="ml-0.5 text-warning-subtle-foreground">*</span>}
        </span>
        <div className="flex items-center">
          <CustomFieldValueInput definition={def} onSave={onSave} value={currentValue} />
        </div>
      </>
    );
  },
);
