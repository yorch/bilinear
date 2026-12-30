import type { Editor } from '@tiptap/react';
import { ReactRenderer } from '@tiptap/react';
import { type ComponentType, type RefAttributes, useEffect } from 'react';

const POPUP_GAP = 4;

type ClientRect = (() => DOMRect | null) | null | undefined;

const EDITOR_ARIA = ['aria-activedescendant', 'aria-controls', 'aria-expanded'];

function clearEditorAria(editorDom: Element) {
  for (const name of EDITOR_ARIA) {
    editorDom.removeAttribute(name);
  }
}

/**
 * Focus stays in the editor while a suggestion list is open, so the editor is
 * what has to tell a screen reader which option is highlighted.
 */
export function useEditorActiveOption(
  editorDom: Element | undefined,
  listboxId: string,
  activeOptionId: string | undefined,
) {
  useEffect(() => {
    if (!editorDom || !activeOptionId) {
      return;
    }
    editorDom.setAttribute('aria-controls', listboxId);
    editorDom.setAttribute('aria-expanded', 'true');
    editorDom.setAttribute('aria-activedescendant', activeOptionId);
    return () => clearEditorAria(editorDom);
  }, [editorDom, listboxId, activeOptionId]);
}

interface SuggestionListProps<Item> {
  command: (item: Item) => void;
  editorDom?: Element;
  items: Item[];
}

interface SuggestionProps<Item> extends Omit<SuggestionListProps<Item>, 'editorDom'> {
  clientRect?: ClientRect;
  editor: Editor;
}

/**
 * Where a suggestion popup must be attached. A modal `<dialog>` lives in the
 * browser's top layer and makes everything outside itself inert, so a popup on
 * `document.body` would be painted underneath it and ignore the pointer
 * whatever its z-index.
 */
export function suggestionPopupHost(editorDom: Element): HTMLElement {
  return editorDom.closest('dialog') ?? document.body;
}

/**
 * Position a fixed popup below the caret, flipping above when there is no room
 * and clamping to the viewport. `fallback` covers the moment before the popup
 * has been laid out and can be measured.
 */
function positionPopup(
  popup: HTMLDivElement,
  clientRect: ClientRect,
  fallback: { height: number; width: number },
) {
  const rect = clientRect?.();
  if (!rect) {
    return;
  }
  const measured = popup.getBoundingClientRect();
  const width = measured.width || fallback.width;
  const height = measured.height || fallback.height;

  let top = rect.bottom + POPUP_GAP;
  if (top + height > window.innerHeight) {
    top = rect.top - height - POPUP_GAP;
  }
  const left = Math.min(rect.left, window.innerWidth - width - POPUP_GAP);

  popup.style.top = `${Math.max(0, top)}px`;
  popup.style.left = `${Math.max(0, left)}px`;
}

/**
 * The `render` half of a TipTap suggestion: a floating React list at the caret.
 * Shared by the slash menu and every mention flavour.
 */
export function createSuggestionRender<Item>(
  List: ComponentType<
    SuggestionListProps<Item> & RefAttributes<{ onKeyDown: (event: KeyboardEvent) => boolean }>
  >,
  fallback: { height: number; width: number },
) {
  return () => {
    let component: ReactRenderer<{ onKeyDown: (event: KeyboardEvent) => boolean }> | null = null;
    let popup: HTMLDivElement | null = null;
    let editorDom: Element | null = null;

    const close = () => {
      if (editorDom) {
        clearEditorAria(editorDom);
      }
      component?.destroy();
      popup?.remove();
      component = null;
      popup = null;
    };

    return {
      onExit: close,
      onKeyDown({ event }: { event: KeyboardEvent }) {
        if (event.key === 'Escape' && popup) {
          close();
          return true;
        }
        return component?.ref?.onKeyDown(event) ?? false;
      },
      onStart(props: SuggestionProps<Item>) {
        popup = document.createElement('div');
        popup.style.cssText = 'position:fixed;z-index:9999;pointer-events:auto;';
        editorDom = props.editor.view.dom;
        suggestionPopupHost(editorDom).appendChild(popup);
        component = new ReactRenderer(List, {
          editor: props.editor,
          props: { command: props.command, editorDom, items: props.items },
        });
        popup.appendChild(component.element);
        positionPopup(popup, props.clientRect, fallback);
      },
      onUpdate(props: SuggestionProps<Item>) {
        component?.updateProps({ command: props.command, items: props.items });
        if (popup) {
          positionPopup(popup, props.clientRect, fallback);
        }
      },
    };
  };
}
