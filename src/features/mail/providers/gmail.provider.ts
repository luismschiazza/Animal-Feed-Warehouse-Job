import { Injectable } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { Transporter } from 'nodemailer';
import { isMailAddress, isMailConfigText } from '../mail-config';

@Injectable()
export class GmailProvider {
  private transporter?: Transporter;

  getTransporter(): Transporter {
    if (this.transporter) return this.transporter;
    const { MAIL_USER: user, MAIL_PASS: pass } = process.env;
    if (!isMailAddress(user) || !isMailConfigText(pass))
      throw new Error('Mail transport configuration invalid');
    this.transporter = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
    return this.transporter;
  }
}
