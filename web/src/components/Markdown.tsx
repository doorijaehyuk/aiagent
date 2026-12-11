import { memo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AgentInfo } from '../../../shared/protocol';
import { MENTION_RE, safeColor } from '../lib/util';
import { Icon } from './ui';

const MENTION_HREF = '#mention-';

/** 코드 영역(```…```, `…`) 밖의 @id 를 멘션 링크로 바꾼다 */
export function linkifyMentions(src: string, known: Set<string>): string {
  const parts = src.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/);
  return parts
    .map((p, i) => {
      if (i % 2 === 1) return p;
      return p.replace(MENTION_RE, (all, pre: string, id: string) => {
        const key = id.toLowerCase();
        if (key !== 'all' && !known.has(key)) return all;
        return `${pre}[@${id}](${MENTION_HREF}${encodeURIComponent(key)})`;
      });
    })
    .join('');
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return textOf((node as { props: { children?: ReactNode } }).props.children);
  }
  return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  let lang = '';
  const child = Array.isArray(children) ? children[0] : children;
  if (child && typeof child === 'object' && 'props' in child) {
    const cls = (child as { props: { className?: string } }).props.className || '';
    lang = /language-([\w+-]+)/.exec(cls)?.[1] ?? '';
  }
  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span>{lang || 'code'}</span>
        <button
          className="codeblock-copy"
          onClick={() => {
            void navigator.clipboard?.writeText(textOf(children).replace(/\n$/, '')).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          <Icon name={copied ? 'check' : 'copy'} size={13} />
          {copied ? '복사됨' : '복사'}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function makeComponents(agents: Map<string, AgentInfo>): Components {
  return {
    a({ href, children }) {
      if (href?.startsWith(MENTION_HREF)) {
        const id = decodeURIComponent(href.slice(MENTION_HREF.length));
        const a = agents.get(id);
        const color = id === 'all' ? 'var(--accent)' : safeColor(a?.color);
        return (
          <span className="mention" style={{ ['--mc' as string]: color }} title={a ? `${a.name} (${a.id})` : '방의 모든 에이전트'}>
            {children}
          </span>
        );
      }
      return (
        <a href={href} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      );
    },
    pre({ children }) {
      return <CodeBlock>{children}</CodeBlock>;
    },
    table({ children }) {
      return (
        <div className="table-wrap">
          <table>{children}</table>
        </div>
      );
    },
  };
}

export const Markdown = memo(function Markdown({
  text,
  agents,
}: {
  text: string;
  agents: Map<string, AgentInfo>;
}) {
  const known = new Set(Array.from(agents.keys(), (k) => k.toLowerCase()));
  // id 대소문자 무시 조회용 맵
  const lower = new Map(Array.from(agents.values(), (a) => [a.id.toLowerCase(), a]));
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={makeComponents(lower)}>
        {linkifyMentions(text, known)}
      </ReactMarkdown>
    </div>
  );
});
