import './prismDefaults';
import Prism, { type TokenStream } from 'prismjs';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-markdown';

export type TokenLines = [string, string][][];

self.onmessage = ({ data }: MessageEvent<{ source: string; language: string }>) => {
  const grammar = Prism.languages[data.language];
  if (!grammar || !Object.hasOwn(Prism.languages, data.language)) return;
  const lines: TokenLines = [[]];
  function visit(stream: TokenStream, type = '') {
    if (typeof stream === 'string') {
      stream.split('\n').forEach((part, index) => {
        if (index) lines.push([]);
        if (part) lines[lines.length - 1].push([type, part]);
      });
    } else if (Array.isArray(stream)) {
      stream.forEach(token => visit(token, type));
    } else {
      visit(stream.content, stream.type);
    }
  }
  visit(Prism.tokenize(data.source, grammar));
  self.postMessage(lines);
};
