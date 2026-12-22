import { Injectable, Logger } from '@nestjs/common';
import { SendMailOptions } from '../interfaces/send-mail-options.interface';
import { isMailAddress, isMailConfigText } from '../mail-config';
import { GmailProvider } from '../providers/gmail.provider';
import { TemplateEngineProvider } from '../providers/template-engine.provider';
import { submitMail } from './mail-submission';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(
    private readonly gmailProvider: GmailProvider,
    private readonly templateEngine: TemplateEngineProvider,
  ) {}

  async send(options: SendMailOptions): Promise<void> {
    const { MAIL_FROM: name, MAIL_FROM_MAIL: address } = process.env;
    if (!isMailConfigText(name) || !isMailAddress(address))
      throw new Error('Mail sender configuration invalid');
    const transporter = this.gmailProvider.getTransporter();
    const html = await this.templateEngine.render(options.template, options.context ?? {});

    await submitMail(
      transporter,
      { from: { name, address }, to: options.to, subject: options.subject, html },
      this.logger,
    );
  }
}
