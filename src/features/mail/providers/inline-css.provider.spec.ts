import { InlineCssProvider } from './inline-css.provider';

describe('InlineCssProvider asset regression', () => {
  it('loads CSS relative to its module, independent of process.cwd(), and actually inlines it', async () => {
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue('/nonexistent-disposable-cwd');
    let provider: InlineCssProvider;
    try {
      provider = new InlineCssProvider();
    } finally {
      cwd.mockRestore();
    }
    const html = await provider.apply(
      '<html><body><h1 class="title">Offline fixture</h1></body></html>',
    );
    expect(html).toContain('Offline fixture');
    expect(html).toMatch(/style="[^"]*font-size: 20px/);
  });

  it('inlines local and embedded CSS without loading linked stylesheets', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled'));
    try {
      const source =
        '<html><head><link rel="stylesheet" href="https://example.invalid/external.css">' +
        '<link rel="stylesheet" href="missing.css"><style>.title { letter-spacing: 2px; }</style></head>' +
        '<body><h1 class="title" style="font-size: 24px">Offline &amp; styled</h1></body></html>';
      const provider = new InlineCssProvider();
      const [html, concurrent] = await Promise.all([
        provider.apply(source),
        provider.apply(source),
      ]);
      expect(concurrent).toEqual(html);
      expect(fetch).not.toHaveBeenCalled();
      expect(html).toContain('<style>.title { letter-spacing: 2px; }</style>');
      expect(html).toContain('Offline &amp; styled');
      const declarations = /<h1[^>]*style="([^"]+)"/.exec(html)?.[1]?.split(';');
      expect(declarations).toContain('letter-spacing: 2px');
      expect(declarations).toContain('font-size: 24px');
      expect(declarations).not.toContain('font-size: 20px');
      expect(declarations).toContain('color: #1f2933');
    } finally {
      fetch.mockRestore();
    }
  });
});
