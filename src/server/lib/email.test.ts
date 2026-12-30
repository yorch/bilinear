import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./branding', () => ({ getAppName: async () => 'Bilinear' }));

import {
  __testing,
  sendAssignmentNotificationEmail,
  sendMagicLinkEmail,
  sendOrganizationInviteEmail,
} from './email';

/**
 * `branding.appName` used to be a build-time constant and is now a
 * database-backed knob, so it crosses a trust boundary it did not before. These
 * cover the two places it lands in something that parses structure rather than
 * text: the `From` header and the email body's HTML.
 */
describe('fromDisplayName', () => {
  it('strips characters that would end the quoted phrase', () => {
    // Left raw this address-parses into a second, attacker-chosen mailbox.
    const injected = 'Acme" <mail@elsewhere.test>, "x';
    const cleaned = __testing.fromDisplayName(injected);
    expect(cleaned).not.toContain('"');
    expect(cleaned).toBe('Acme <mail@elsewhere.test>, x');
  });

  it('strips CR and LF, which would splice headers', () => {
    expect(__testing.fromDisplayName('Acme\r\nBcc: victim@example.com')).toBe(
      'AcmeBcc: victim@example.com',
    );
  });

  it('caps the length and falls back when nothing survives', () => {
    expect(__testing.fromDisplayName('x'.repeat(500))).toHaveLength(64);
    expect(__testing.fromDisplayName('""')).toBe('Bilinear');
    expect(__testing.fromDisplayName('   ')).toBe('Bilinear');
  });
});

describe('recipients', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Every envelope nodemailer would have produced while `send` ran. The suite's
   * global setup replaces nodemailer with a stub, so each recorded message is
   * replayed through the real JSON transport, whose address parser is what the
   * attack relies on.
   */
  async function envelopes(send: () => Promise<void>): Promise<string[][]> {
    const real = await vi.importActual<typeof import('nodemailer')>('nodemailer');
    const mails: object[] = [];
    vi.spyOn(nodemailer, 'createTransport').mockImplementation((() => ({
      sendMail: async (mail: object) => {
        mails.push(mail);
        return { messageId: 'test' };
      },
    })) as never);
    await send();
    const json = real.createTransport({ jsonTransport: true });
    return Promise.all(mails.map(async mail => (await json.sendMail(mail)).envelope.to));
  }

  it('the real parser does split a string recipient (the premise of these tests)', async () => {
    const real = await vi.importActual<typeof import('nodemailer')>('nodemailer');
    const info = await real
      .createTransport({ jsonTransport: true })
      .sendMail({ from: 'a@b.test', subject: 's', text: 't', to: '1,victim@corp.test' });
    expect(info.envelope.to).toEqual(['victim@corp.test']);
  });

  // nodemailer parses a string `to` as an address list: each of these would be
  // delivered to victim@corp.test.
  const SMUGGLED = ['1,victim@corp.test', 'zz<victim@corp.test>', '2;victim@corp.test'];

  it('never lets nodemailer re-parse an address into someone else’s mailbox', async () => {
    for (const to of SMUGGLED) {
      const sent = await envelopes(async () => {
        await sendMagicLinkEmail(to, '123456');
        await sendOrganizationInviteEmail({
          expiryDays: 7,
          inviterName: 'Ada',
          inviteUrl: 'https://app.test/invite/x',
          organizationName: 'Acme',
          to,
        });
        await sendAssignmentNotificationEmail({
          actorName: 'Ada',
          issueIdentifier: 'ENG-1',
          issueTitle: 'T',
          issueUrl: 'https://app.test/i',
          to,
        });
      });
      expect(sent).toHaveLength(3);
      for (const recipients of sent) {
        expect(recipients).not.toContain('victim@corp.test');
        expect(recipients.length).toBeLessThanOrEqual(1);
      }
    }
  });

  it('still delivers to an ordinary address', async () => {
    const sent = await envelopes(() => sendMagicLinkEmail('ada@example.com', '123456'));
    expect(sent).toEqual([['ada@example.com']]);
  });
});
