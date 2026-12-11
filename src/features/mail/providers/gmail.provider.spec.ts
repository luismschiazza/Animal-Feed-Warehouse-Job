import * as nodemailer from 'nodemailer';
import { GmailProvider } from './gmail.provider';

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

describe('Gmail transport configuration (no connection)', () => {
  const user = process.env.MAIL_USER;
  const pass = process.env.MAIL_PASS;
  const factory = jest.mocked(nodemailer.createTransport);
  afterEach(() => {
    if (user === undefined) delete process.env.MAIL_USER;
    else process.env.MAIL_USER = user;
    if (pass === undefined) delete process.env.MAIL_PASS;
    else process.env.MAIL_PASS = pass;
    factory.mockReset();
  });

  it('does not initialize SMTP when the module is constructed; rejects missing credentials at use', () => {
    delete process.env.MAIL_USER;
    delete process.env.MAIL_PASS;
    const provider = new GmailProvider();
    expect(factory).not.toHaveBeenCalled();
    expect(() => provider.getTransporter()).toThrow(/^Mail transport configuration invalid$/);
    expect(factory).not.toHaveBeenCalled();
  });

  it('preserves Gmail service and creates one non-pool transport from valid local configuration', () => {
    process.env.MAIL_USER = 'fixture@example.invalid';
    process.env.MAIL_PASS = 'offline fixture';
    factory.mockReturnValue({} as ReturnType<typeof nodemailer.createTransport>);
    const provider = new GmailProvider();
    expect(provider.getTransporter()).toBe(provider.getTransporter());
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledWith({
      service: 'gmail',
      auth: { user: 'fixture@example.invalid', pass: 'offline fixture' },
    });
  });
});
