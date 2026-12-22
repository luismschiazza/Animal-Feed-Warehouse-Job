import { Logger } from '@nestjs/common';
import { SendMailOptions } from '../interfaces/send-mail-options.interface';

type Message = Pick<SendMailOptions, 'to' | 'subject'> & {
  from: { name: string; address: string };
  html: string;
};
type Transport = {
  sendMail(message: Message): Promise<{ accepted?: unknown[]; rejected?: unknown[] }>;
};

export async function submitMail(
  transport: Transport,
  message: Message,
  logger: Pick<Logger, 'log' | 'warn' | 'error'>,
) {
  try {
    const result = await transport.sendMail(message);
    if (!result.accepted?.length) throw new Error('No SMTP acceptance reported');
    if (result.rejected?.length) logger.warn('SMTP accepted only some recipients');
    else logger.log('SMTP accepted submission');
  } catch {
    // Missing confirmation is not proof of non-acceptance. Do not retry here.
    logger.error('SMTP submission not confirmed');
    throw new Error('SMTP submission not confirmed');
  }
}
