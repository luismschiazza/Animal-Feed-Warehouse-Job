import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as handlebars from 'handlebars';
import * as path from 'path';
import { InlineCssProvider } from './inline-css.provider';

@Injectable()
export class TemplateEngineProvider {
  private compiled?: handlebars.TemplateDelegate;

  constructor(private readonly inlineCss: InlineCssProvider) {}

  private compileNotification(): handlebars.TemplateDelegate {
    // Fixed packaged assets, resolved equally from source and dist. Do not use a
    // caller-supplied filename or register partials in the global runtime.
    const root = path.join(__dirname, '..', 'templates', 'shared');
    const engine = handlebars.create();
    try {
      engine.registerPartial(
        'mail-layout',
        fs.readFileSync(path.join(root, 'mail-layout.hbs'), 'utf8'),
      );
      return engine.compile(fs.readFileSync(path.join(root, 'notification.hbs'), 'utf8'));
    } catch {
      throw new Error('Mail template assets unavailable');
    }
  }

  async render(
    templateRelativePath: string,
    context: Record<string, unknown> = {},
  ): Promise<string> {
    if (templateRelativePath !== 'shared/notification.hbs')
      throw new Error('Unknown mail template');
    const compiled = (this.compiled ??= this.compileNotification());

    const defaultContext = {
      year: new Date().getFullYear(),
      appName: process.env.MAIL_FROM,
    };

    const html = compiled({
      ...defaultContext,
      ...context,
    });

    return this.inlineCss.apply(html);
  }
}
