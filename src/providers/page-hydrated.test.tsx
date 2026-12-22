import { act } from '@testing-library/react';
import { observable, runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { type ReactNode, Suspense, use, useEffect } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { afterHydration } from '@/lib/after-hydration';
import { PageHydrated } from './page-hydrated';

/**
 * The workspace shell in miniature: a layout above the Suspense boundary fills
 * a store, and the page inside it arrives later than the layout hydrates.
 */
it('holds store writes back until a page that streams in late has hydrated', async () => {
  const store = observable({ rows: 0 });
  const Page = observer(() => (store.rows ? <ul>{store.rows}</ul> : <p>Loading</p>));
  function Segment({ ready }: { ready: Promise<void> | null }) {
    if (ready) {
      use(ready);
    }
    return (
      <>
        <Page />
        <PageHydrated />
      </>
    );
  }
  function Layout({ children }: { children: ReactNode }) {
    useEffect(() => afterHydration(() => runInAction(() => (store.rows = 3))), []);
    return <Suspense fallback={null}>{children}</Suspense>;
  }

  const container = document.createElement('div');
  container.innerHTML = renderToString(
    <Layout>
      <Segment ready={null} />
    </Layout>,
  );

  let arrive = () => {};
  const ready = new Promise<void>(resolve => {
    arrive = resolve;
  });
  const onRecoverableError = vi.fn();
  await act(async () => {
    hydrateRoot(
      container,
      <Layout>
        <Segment ready={ready} />
      </Layout>,
      { onRecoverableError },
    );
  });
  await act(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(container.innerHTML).toContain('<p>Loading</p>');

  await act(async () => arrive());
  await act(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(container.innerHTML).toContain('<ul>3</ul>');
  expect(onRecoverableError).not.toHaveBeenCalled();
});
