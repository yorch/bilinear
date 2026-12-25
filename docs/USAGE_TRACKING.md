# Usage tracking (PostHog and Google Analytics)

Optional, and off until a platform admin enters the ids of their own accounts.
Nothing is sent to the authors of this software. The product's own "Analytics"
pages (velocity, burndown) are unrelated.

| Tool             | Where it runs                                             | What it gets                                                    |
| ---------------- | --------------------------------------------------------- | --------------------------------------------------------------- |
| PostHog          | Signed-in workspaces                                      | Page views, named events, user and workspace ids, optional replay |
| Google Analytics | Sign-in, onboarding, invitations, public roadmaps         | Page views, `login` / `workspace_created` / …, campaign parameters |

## Turning it on

In `/admin/config`, under **Usage tracking**. Changes apply from the next page
load; no rebuild or restart.

| Setting                         | Environment default      | Value                                                  |
| ------------------------------- | ------------------------ | ------------------------------------------------------ |
| `tracking.posthogKey`           | `POSTHOG_KEY`            | Project key, `phc_…`. Never a personal key (`phx_…`)   |
| `tracking.posthogHost`          | `POSTHOG_HOST`           | `https://us.i.posthog.com`, the `eu` one, or your own  |
| `tracking.posthogSessionReplay` | `POSTHOG_SESSION_REPLAY` | Off by default. Also enable replay in the PostHog project |
| `tracking.gaMeasurementId`      | `GA_MEASUREMENT_ID`      | `G-…`                                                  |
| `tracking.workspaceEnabled`     | —                        | Each workspace's opt-out, in its own settings page     |

**In Google Analytics, turn off Enhanced Measurement** for the data stream. It
sends page views and link clicks by itself, and only Google's settings can stop
that. Page views would be counted twice, and clicked links reported by address.

## What is never sent

- Real URLs and page titles. A page is its route pattern, `/[workspace]/issue/[id]`:
  addresses hold sign-in codes, e-mail addresses and invitation tokens, and titles
  hold issue titles.
- Names, e-mail addresses, or anything from a mutation's input or result.
- Anything while a platform admin impersonates someone, for a workspace that
  opted out (its public roadmap included), or for a browser that sends Global
  Privacy Control or Do Not Track.

Session replay masks all text and inputs and blanks every attribute that is not
needed for layout. Layout, colours, clicks and the length of words stay visible.

PostHog's identity is kept in `sessionStorage`, not a cookie. Google Analytics
sets its own cookies.

**There is no consent banner.** Where the law requires consent first (the EU and
UK, among others), that is for the operator to arrange before turning this on.

## Adding an event

One line in `src/lib/tracking/events.ts`, keyed by the mutation whose success
causes it. `gql()` reports successful responses, so writes replayed by the
offline queue count when the server accepts them. Properties are fixed values;
a new property name must also be added to `ALLOWED_PROPERTIES` in
`src/lib/tracking/posthog.ts`, which drops everything it does not list.

## Known limits

- Ad blockers stop both tools for some people.
- Feature flags, surveys, autocapture and PostHog error tracking are switched off:
  configuration has its own registry, and errors go to Sentry.
