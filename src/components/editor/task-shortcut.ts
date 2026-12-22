import { Extension, InputRule } from '@tiptap/react';

/**
 * `- [ ] ` and `- [x] ` start a checklist. `- ` has made a bullet by the time
 * the box is typed, and TaskItem's own `[ ] ` rule cannot wrap a list item.
 */
export const TaskShortcut = Extension.create({
  addInputRules() {
    return [
      new InputRule({
        find: /^\s*\[( |x)?\]\s$/i,
        handler: ({ chain, match, range, state }) => {
          if (state.doc.resolve(range.from).node(-1)?.type.name !== 'listItem') {
            return null;
          }
          chain()
            .deleteRange(range)
            .liftListItem('listItem')
            .toggleTaskList()
            .updateAttributes('taskItem', { checked: match[1]?.toLowerCase() === 'x' })
            .run();
        },
      }),
    ];
  },
  name: 'taskShortcut',
});
