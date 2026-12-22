import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InlineCssProvider } from '../mail/providers/inline-css.provider';
import { TemplateEngineProvider } from '../mail/providers/template-engine.provider';
import { submitMail } from '../mail/services/mail-submission';

export function requireStockTraceLabMail() {
  if (
    !['test', 'development'].includes(process.env.NODE_ENV ?? '') ||
    process.env.STOCK_RECEIPTS_SYNTHETIC !== 'true' ||
    process.env.STOCK_TRACE_SYNTHETIC !== 'true' ||
    process.env.STOCK_TRACE_MAIL_LAB !== 'true'
  )
    throw new NotFoundException('Synthetic trace record not found');
}

const sink = 'stock-notice@example.invalid';
// This adapter cannot perform I/O. There is no SMTP transport, configuration or owner address.
const fakeTransport = { sendMail: async () => ({ accepted: [sink] }) };

@Injectable()
export class StockTraceLabMail {
  private readonly logger = new Logger(StockTraceLabMail.name);
  private renderer?: TemplateEngineProvider;

  async submit() {
    requireStockTraceLabMail();
    const renderer = (this.renderer ??= new TemplateEngineProvider(new InlineCssProvider()));
    const subject = 'Synthetic stock regularization';
    const html = await renderer.render('shared/notification.hbs', {
      userName: 'Owner <fixture>',
      appName: 'Warehouse laboratory',
      subject,
      message: 'A synthetic stock receipt was regularized.',
    });
    await submitMail(
      fakeTransport,
      { from: { name: 'Warehouse laboratory', address: sink }, to: sink, subject, html },
      {
        log: () => this.logger.log('Lab submission accepted (simulated)'),
        warn: () => this.logger.warn('Lab submission partially accepted (simulated)'),
        error: () => this.logger.error('Lab submission not confirmed'),
      },
    );
  }
}
