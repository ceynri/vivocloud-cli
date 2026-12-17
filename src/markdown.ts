import { createDocument } from '@mixmark-io/domino';
import TurndownService from 'turndown';
import { Fault } from './core.js';
import type { NoteDocument, Resource } from './notes.js';
import type { AudioEntry, Segment } from './recordings.js';

export function literal(value: string) {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\[\]*_~`]/g, '\\$&')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function attachment(node: Element, resources: Resource[]) {
  const guid = node.getAttribute('guid');
  const filename = node.getAttribute('filename') || '';
  const src = node.getAttribute('src') || '';
  const exact = guid && resources.find((r) => r.id === guid);
  if (exact) return exact;
  const matches = resources.filter(
    (r) =>
      r.name === filename ||
      filename.includes(r.id) ||
      src.split(/[/?#]/).includes(r.id) ||
      src === 'asset:' + r.id,
  );
  return matches.length === 1 ? matches[0] : undefined;
}
function resourceLink(resource: Resource, relative?: string) {
  const name = literal(resource.name);
  if (!relative) return '【附件 ' + name + '】';
  const image =
    /^(?:image\/)?(?:png|jpg|jpeg|webp|gif|bmp|heic)$/i.test(resource.mime) ||
    /\.(?:png|jpe?g|webp|gif|bmp|heic)$/i.test(resource.name);
  const url = relative
    .split('/')
    .map((s) => encodeURIComponent(s).replace(/\(/g, '%28').replace(/\)/g, '%29'))
    .join('/');
  return (image ? '!' : '') + '[' + name + '](' + url + ')';
}

function table(node: HTMLElement, convert: (cell: Element) => string) {
  const values = Array.from(node.querySelectorAll('tr'), (row) =>
    Array.from(row.querySelectorAll('td,th'), (c) =>
      convert(c).trim().replace(/\r?\n/g, ' ').replace(/\|/g, '\\|'),
    ),
  );
  const width = Math.max(0, ...values.map((row) => row.length));
  if (!width) return '';
  const lines = values.map(
    (row) => '| ' + [...row, ...Array(width - row.length).fill('')].join(' | ') + ' |',
  );
  lines.splice(1, 0, '|' + ' --- |'.repeat(width));
  return '\n\n' + lines.join('\n') + '\n\n';
}

export function markdown(doc: NoteDocument, paths = new Map<string, string>()) {
  const root = createDocument().body;
  // HTML treats the slash on a custom element as a parse error and swallows
  // everything up to its closing tag. Normalize the empty vivo widgets first.
  root.innerHTML = doc.html.replace(
    /<(vnote-(?:image|audio2?|video|doc|divider))\b((?:[^"'<>]|"[^"]*"|'[^']*')*)\/\s*>/gi,
    '<$1$2></$1>',
  );
  // HTML is inert. Never fetch external URLs, run embedded content or write a remote URL to an img tag.
  const warnings = new Set<string>();
  const linked = new Set<string>();
  const replacements = new Map<string, string>();
  for (const el of root.querySelectorAll('script,style,iframe,object,embed,template,svg,form')) {
    el.parentNode?.removeChild(el);
    warnings.add('已省略嵌入式网页或非文本内容。');
  }
  for (const el of root.querySelectorAll('*')) {
    const tag = el.localName;
    if (tag === 'vnote-divider') {
      el.parentNode?.replaceChild(root.ownerDocument.createElement('hr'), el);
    } else if (
      [
        'vnote-image',
        'vnote-audio',
        'vnote-audio2',
        'vnote-video',
        'vnote-doc',
        'img',
        'audio',
        'video',
      ].includes(tag)
    ) {
      const found = attachment(el, doc.resources);
      const marker = String(replacements.size);
      if (!found) {
        if (tag.startsWith('vnote-')) warnings.add('有专有附件未能匹配到文件，请核对原笔记。');
        else warnings.add('已省略外部媒体链接。');
      } else linked.add(found.id);
      replacements.set(marker, found ? resourceLink(found, paths.get(found.id)) : '【未匹配的媒体】');
      const placeholder = root.ownerDocument.createElement('vivo-local-asset');
      placeholder.textContent = marker;
      el.parentNode?.replaceChild(placeholder, el);
    } else if (tag.startsWith('vnote-') && tag !== 'vnote-todo') {
      warnings.add('部分专有内容块仅保留可读文字。');
    }
  }
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    hr: '---',
  });
  service.addRule('media', {
    filter: (node) => node.localName === 'vivo-local-asset',
    replacement: (_, node) => replacements.get(node.textContent ?? '') ?? '',
  });
  service.addRule('checklist', {
    filter: (node) => node.localName === 'vnote-todo',
    replacement: (content) => '\n\n' + content.trim() + '\n\n',
  });
  service.addRule('check', {
    filter: (node) => node.localName === 'todo-item',
    replacement: (content, node) => {
      const done = node.getAttribute('done');
      if (done !== 'true' && done !== 'false') warnings.add('有待办项完成状态未知。');
      return '\n- [' + (done === 'true' ? 'x' : ' ') + '] ' + content.trim();
    },
  });
  service.addRule('styles', {
    filter: (node) => ['span', 'del', 's', 'strike'].includes(node.localName),
    replacement: (content, node) => {
      const style = (node.getAttribute('style') || '').toLowerCase();
      if (/font-weight:\s*(bold|[6-9]00)/.test(style)) content = '**' + content + '**';
      if (/font-style:\s*italic/.test(style)) content = '*' + content + '*';
      if (node.localName !== 'span' || style.includes('line-through')) content = '~~' + content + '~~';
      return content;
    },
  });
  service.addRule('table', {
    filter: 'table',
    replacement: (_, node) => table(node, (cell) => service.turndown(cell as HTMLElement)),
  });
  service.addRule('links', {
    filter: 'a',
    replacement: (content, node) => {
      const href = node.getAttribute('href') ?? '';
      if (!/^(https?:\/\/|mailto:)/i.test(href) || /[\x00-\x20<>\\]/.test(href)) return content;
      return '[' + (content || literal(href)) + '](' + href.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')';
    },
  });
  const escape = service.escape.bind(service);
  service.escape = (input) => escape(input).replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let body = service.turndown(root).trim();
  const extra = doc.resources
    .map((r) => ({ r, link: resourceLink(r, paths.get(r.id)) }))
    .filter(({ r, link }) => !linked.has(r.id) || !body.includes(link))
    .map(({ link }) => link);
  if (extra.length) body += '\n\n## 附件\n\n' + extra.join('\n\n');
  if (!body.trim() && doc.html.trim() && root.textContent?.trim()) {
    throw new Fault('INCOMPLETE', '未能将原子笔记正文转换成 Markdown。');
  }
  return { markdown: body.trim(), warnings: [...warnings] };
}

export function noteMarkdown(doc: NoteDocument, title: string, paths: Map<string, string>) {
  const { markdown: body, warnings } = markdown(doc, paths);
  if (!body && !title) throw new Fault('UNSUPPORTED', '未取得可导出的文字或附件。');
  const content = (title ? '# ' + literal(title) + '\n\n' : '') + body + '\n';
  return { content, warnings };
}

function stamp(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}
function renderSegments(segments: Segment[]) {
  return segments
    .map((s) =>
      [
        s.startMs == null ? '' : '[' + stamp(s.startMs) + ']',
        s.speaker ? literal(s.speaker) : '',
        literal(s.text),
      ]
        .filter(Boolean)
        .join(' '),
    )
    .join('\n\n');
}
export type TextKind = 'transcript' | 'original' | 'arranged' | 'summary';
export function transcriptMarkdown(entry: AudioEntry, kind: TextKind = 'transcript') {
  const { segments, arranged, summary } = entry.transcript;
  const all = kind === 'transcript';
  const blocks = ['# ' + literal(entry.info.title)];
  if ((all || kind === 'summary') && summary)
    blocks.push('## 摘要', summary.split(/\r?\n/).map(literal).join('\n'));
  if ((all || kind === 'arranged') && arranged.length) blocks.push('## 整理稿', renderSegments(arranged));
  if ((all || kind === 'original') && segments.length) blocks.push('## 原文', renderSegments(segments));
  return blocks.join('\n\n') + '\n';
}
