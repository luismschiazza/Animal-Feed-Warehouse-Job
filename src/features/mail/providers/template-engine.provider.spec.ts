import { InlineCssProvider } from './inline-css.provider';
import { TemplateEngineProvider } from './template-engine.provider';

describe('Packaged mail templates', () => {
  it.each([
    '../fixture.hbs',
    '/fixture.hbs',
    'shared/./notification.hbs',
    'shared/mail-layout.hbs',
  ])('rejects non-registered template %s before CSS processing', async (name) => {
    const apply = jest.fn();
    const provider = new TemplateEngineProvider({ apply } as unknown as InlineCssProvider);
    await expect(provider.render(name)).rejects.toThrow(/^Unknown mail template$/);
    expect(apply).not.toHaveBeenCalled();
  });

  it('keeps the layout and CSS, escapes context and does not cache the rendered message', async () => {
    const engine = new TemplateEngineProvider(new InlineCssProvider());
    const render = (userName: string) =>
      engine.render('shared/notification.hbs', {
        userName,
        subject: 'Ração & produtos',
        message: 'Quilos < 10',
      });
    const [first, second] = await Promise.all([render('João <teste>'), render('Outro nome')]);
    expect(first).toContain('João &lt;teste&gt;');
    expect(first).toContain('Ração &amp; produtos');
    expect(first).toContain('Quilos &lt; 10');
    expect(first).toContain('background-color:');
    expect(second).toContain('Outro nome');
    expect(second).not.toContain('João');
  });
});
