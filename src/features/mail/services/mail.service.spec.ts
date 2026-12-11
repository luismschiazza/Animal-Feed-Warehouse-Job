import { Logger } from '@nestjs/common';
import { GmailProvider } from '../providers/gmail.provider';
import { TemplateEngineProvider } from '../providers/template-engine.provider';
import { MailService } from './mail.service';

const destination = 'test@example.invalid';
const options = { to: destination, subject: 'test subject', template: 'shared/notification.hbs' };

describe('SMTP submission — offline', () => {
  const senderName = process.env.MAIL_FROM;
  const sender = process.env.MAIL_FROM_MAIL;
  const sendMail = jest.fn();
  const transport = jest.fn(() => ({ sendMail }));
  const render = jest.fn().mockResolvedValue('<p>offline</p>');
  const service = new MailService(
    { getTransporter: transport } as unknown as GmailProvider,
    { render } as unknown as TemplateEngineProvider,
  );

  beforeEach(() => {
    process.env.MAIL_FROM = 'Loja "teste"';
    process.env.MAIL_FROM_MAIL = 'sender@example.invalid';
    sendMail.mockReset();
    transport.mockClear();
    render.mockClear();
    for (const key of ['warn', 'log', 'error'] as const)
      jest.spyOn(Logger.prototype, key).mockImplementation(() => {});
  });
  afterEach(() => {
    if (senderName === undefined) delete process.env.MAIL_FROM;
    else process.env.MAIL_FROM = senderName;
    if (sender === undefined) delete process.env.MAIL_FROM_MAIL;
    else process.env.MAIL_FROM_MAIL = sender;
    jest.restoreAllMocks();
  });

  it('checks sender before attempting transport or rendering', async () => {
    process.env.MAIL_FROM_MAIL = 'invalid sender';
    await expect(service.send(options)).rejects.toThrow('Mail sender configuration invalid');
    expect(transport).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
  });
  it('uses a structured sender and logs SMTP acceptance, not delivery', async () => {
    sendMail.mockResolvedValue({ accepted: [destination], rejected: [] });
    await service.send(options);
    expect(sendMail).toHaveBeenCalledWith({
      from: { name: 'Loja "teste"', address: 'sender@example.invalid' },
      to: destination,
      subject: options.subject,
      html: '<p>offline</p>',
    });
    expect(Logger.prototype.log).toHaveBeenCalledWith('SMTP accepted submission');
  });
  it('distinguishes partial acceptance without logging addresses or retrying', async () => {
    sendMail.mockResolvedValue({ accepted: [destination], rejected: ['other@example.invalid'] });
    await service.send(options);
    expect(Logger.prototype.warn).toHaveBeenCalledWith('SMTP accepted only some recipients');
    expect(sendMail).toHaveBeenCalledTimes(1);
  });
  it('does not report success if SMTP acceptance is empty', async () => {
    sendMail.mockResolvedValue({ accepted: [], rejected: [destination] });
    await expect(service.send(options)).rejects.toThrow(/^SMTP submission not confirmed$/);
    expect(Logger.prototype.log).not.toHaveBeenCalled();
  });
  it('returns a sanitized uncertain result on transport failure and does not retry', async () => {
    sendMail.mockRejectedValue(new Error('offline credential fixture'));
    await expect(service.send(options)).rejects.toThrow(/^SMTP submission not confirmed$/);
    expect(Logger.prototype.error).toHaveBeenCalledWith('SMTP submission not confirmed');
    expect(sendMail).toHaveBeenCalledTimes(1);
  });
});
