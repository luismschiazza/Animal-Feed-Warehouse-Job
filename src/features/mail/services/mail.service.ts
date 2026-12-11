import { Injectable, Logger } from '@nestjs/common';
import { SendMailOptions } from '../interfaces/send-mail-options.interface';
import { isMailAddress, isMailConfigText } from '../mail-config';
import { GmailProvider } from '../providers/gmail.provider';
import { TemplateEngineProvider } from '../providers/template-engine.provider';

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

    try {
      const result = await transporter.sendMail({
        from: { name, address },
        to: options.to,
        subject: options.subject,
        html,
      });
      if (!result.accepted?.length) throw new Error('No SMTP acceptance reported');
      if (result.rejected?.length) this.logger.warn('SMTP accepted only some recipients');
      else this.logger.log('SMTP accepted submission');
    } catch {
      // Loss of the final response is not proof of non-delivery; do not retry here.
      this.logger.error('SMTP submission not confirmed');
      throw new Error('SMTP submission not confirmed');
    }
  }
}
