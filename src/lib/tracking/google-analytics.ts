import type { UsageEvent } from './events';
import { campaignQuery, referrerOrigin } from './privacy';

type GaWindow = Window & { dataLayer?: unknown[] } & Record<`ga-disable-${string}`, boolean>;

let loadedId: string | null = null;

/** gtag.js reads `arguments` objects off the queue and ignores plain arrays. */
function gtag(..._args: unknown[]): void {
  const w = window as unknown as GaWindow;
  w.dataLayer ??= [];
  // biome-ignore lint/complexity/noArguments: see above.
  w.dataLayer.push(arguments);
}

/** Google's own off switch, which its script checks before every request. */
function setDisabled(id: string, disabled: boolean): void {
  (window as unknown as GaWindow)[`ga-disable-${id}`] = disabled;
}

/** Page fields for every later event, including ones Google adds by itself. */
function pageFields(pattern: string) {
  const { origin, search } = window.location;
  return {
    page_location: `${origin}${pattern}${campaignQuery(search)}`,
    page_referrer: referrerOrigin(document.referrer, origin),
    page_title: pattern,
  };
}

export function startGoogleAnalytics(id: string, pattern: string): void {
  setDisabled(id, false);
  if (loadedId === id) {
    return;
  }
  loadedId = id;
  gtag('js', new Date());
  // Before `config`, or its defaults would be the real address and title.
  gtag('set', pageFields(pattern));
  gtag('config', id, {
    ...pageFields(pattern),
    allow_ad_personalization_signals: false,
    allow_google_signals: false,
    send_page_view: false,
  });
  const script = document.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
  document.head.append(script);
}

/** The script can't be unloaded, so it is told to stay quiet. */
export function stopGoogleAnalytics(id: string): void {
  setDisabled(id, true);
}

export function reportPageView(pattern: string): void {
  const fields = pageFields(pattern);
  gtag('set', fields);
  gtag('event', 'page_view', fields);
}

export function reportEvent({ name, props }: UsageEvent): void {
  gtag('event', name, props ?? {});
}
