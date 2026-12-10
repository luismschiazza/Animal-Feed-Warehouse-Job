import { initWasm, inline } from '@css-inline/css-inline-wasm';
import { Injectable } from '@nestjs/common';
import * as fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

let rendererReady: Promise<unknown> | undefined;

@Injectable()
export class InlineCssProvider {
  private cssContent: string;

  constructor() {
    // Keep the asset next to mail code in both src (development) and dist (production).
    const cssPath = path.join(__dirname, '..', 'style', 'mail.css');

    this.cssContent = fs.readFileSync(cssPath, 'utf8');
  }

  async apply(html: string): Promise<string> {
    // All renders share one initialization from the installed, lockfile-pinned asset.
    rendererReady ??= initWasm(
      readFile(require.resolve('@css-inline/css-inline-wasm/index_bg.wasm')),
    );
    await rendererReady;
    return inline(html, {
      extraCss: this.cssContent,
      keepStyleTags: true,
      loadRemoteStylesheets: false,
    });
  }
}
