import { describe, expect, it } from 'vitest';
import { translate } from '@/lib/i18n';
import { filterSlashCommands, slashItemDescription, slashItemTitle } from './slash-commands';

const es = (key: string) => translate('es', key);

describe('filterSlashCommands', () => {
  it('matches the titles the menu shows, not their English originals', () => {
    expect(filterSlashCommands('casilla', es).map(i => i.id)).toEqual(['task-list']);
  });

  it('has a translated title and description for every item', () => {
    const items = filterSlashCommands('', es);
    expect(items).toHaveLength(13);
    for (const item of items) {
      expect(slashItemTitle(item, es)).not.toContain('slashMenu');
      expect(slashItemDescription(item, es)).not.toContain('slashMenu');
    }
  });
});
