import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOfflineLinkGuard, useOfflineSafeRouter } from './use-offline-navigation';

const push = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ push }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
const warning = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { warning } }));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (k: string) => k }));

const navigated = vi.fn();
function Page() {
  useOfflineLinkGuard();
  // Like `next/link`: navigates from its own click handler.
  const onClick = (e: React.MouseEvent) => {
    e.preventDefault();
    navigated();
  };
  return (
    <>
      <a href="/acme/projects" onClick={onClick}>
        <span>Projects</span>
      </a>
      <a href={`${window.location.pathname}#comments`} onClick={onClick}>
        Comments
      </a>
      <a href="https://example.com/" onClick={onClick}>
        Elsewhere
      </a>
    </>
  );
}

const setOnline = (online: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('offline navigation', () => {
  it('keeps the page and says why when a link to another page is clicked offline', () => {
    setOnline(false);
    render(<Page />);
    fireEvent.click(screen.getByText('Projects'));
    expect(navigated).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith('sync.cannotOpenOffline');

    fireEvent.click(screen.getByText('Comments'));
    fireEvent.click(screen.getByText('Elsewhere'));
    expect(navigated).toHaveBeenCalledTimes(2);
  });

  it('leaves links alone online', () => {
    setOnline(true);
    render(<Page />);
    fireEvent.click(screen.getByText('Projects'));
    expect(navigated).toHaveBeenCalledTimes(1);
  });

  it('applies to navigation from shortcuts too', () => {
    const { result } = renderHook(() => useOfflineSafeRouter());
    setOnline(false);
    result.current.push('/acme/inbox');
    expect(push).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledTimes(1);
    setOnline(true);
    result.current.push('/acme/inbox');
    expect(push).toHaveBeenCalledWith('/acme/inbox', undefined);
  });
});
