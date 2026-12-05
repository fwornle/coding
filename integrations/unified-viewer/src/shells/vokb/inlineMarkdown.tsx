// Ported verbatim from OKM viewer/src/utils/inlineMarkdown.tsx.
/**
 * Lightweight inline-markdown renderer.
 *
 * Converts a subset of markdown syntax to React elements:
 *   **bold**           →  <strong>
 *   *italic*           →  <em>
 *   `code`             →  <code>
 *   https://…          →  <a> (bare URLs auto-linked)
 *   [label](url)       →  <a> (markdown links)
 *
 * Handles nested bold+italic but keeps the implementation minimal —
 * no block-level elements, no images.
 */

import React from 'react';

/** Token types emitted by the scanner */
type Token =
  | { type: 'text'; value: string }
  | { type: 'bold'; children: Token[] }
  | { type: 'italic'; children: Token[] }
  | { type: 'code'; value: string }
  | { type: 'link'; label: string; url: string };

/**
 * Tokenize an inline-markdown string into a flat/nested token list.
 *
 * We scan left-to-right, greedily matching `**`, `*`, and backtick
 * delimiters. Unmatched delimiters are emitted as literal text.
 */
function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let buf = '';

  const flush = () => {
    if (buf) {
      tokens.push({ type: 'text', value: buf });
      buf = '';
    }
  };

  while (i < src.length) {
    // Backtick code span
    if (src[i] === '`') {
      flush();
      const end = src.indexOf('`', i + 1);
      if (end === -1) {
        buf += '`';
        i++;
      } else {
        tokens.push({ type: 'code', value: src.slice(i + 1, end) });
        i = end + 1;
      }
      continue;
    }

    // Markdown link: [label](url)
    if (src[i] === '[') {
      const closeBracket = src.indexOf(']', i + 1);
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const closeParen = src.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          flush();
          const label = src.slice(i + 1, closeBracket);
          const url = src.slice(closeBracket + 2, closeParen);
          tokens.push({ type: 'link', label, url });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bare URL: https://... or http://...
    if ((src.startsWith('https://', i) || src.startsWith('http://', i))) {
      flush();
      // Grab until whitespace or end — then strip trailing punctuation
      let end = i;
      while (end < src.length && !/\s/.test(src[end])) end++;
      let url = src.slice(i, end);
      // Strip trailing punctuation that is likely sentence-ending, not part of URL
      // But preserve trailing / which is common in URLs
      while (url.length > 0 && /[),;!?.>]$/.test(url) && !url.endsWith('/')) {
        url = url.slice(0, -1);
        end--;
      }
      tokens.push({ type: 'link', label: url, url });
      i = end;
      continue;
    }

    // Bold: **...**
    if (src[i] === '*' && src[i + 1] === '*') {
      flush();
      const end = src.indexOf('**', i + 2);
      if (end === -1) {
        buf += '**';
        i += 2;
      } else {
        const inner = src.slice(i + 2, end);
        tokens.push({ type: 'bold', children: tokenize(inner) });
        i = end + 2;
      }
      continue;
    }

    // Italic: *...*  (single asterisk, not followed by another)
    if (src[i] === '*' && src[i + 1] !== '*') {
      flush();
      // Find the closing single * that isn't part of **
      let end = -1;
      for (let j = i + 1; j < src.length; j++) {
        if (src[j] === '*' && src[j + 1] !== '*' && (j === 0 || src[j - 1] !== '*')) {
          end = j;
          break;
        }
      }
      if (end === -1) {
        buf += '*';
        i++;
      } else {
        const inner = src.slice(i + 1, end);
        tokens.push({ type: 'italic', children: tokenize(inner) });
        i = end + 1;
      }
      continue;
    }

    buf += src[i];
    i++;
  }

  flush();
  return tokens;
}

/** Render a token tree into React elements */
function renderTokens(tokens: Token[], keyPrefix = ''): React.ReactNode[] {
  return tokens.map((tok, idx) => {
    const key = `${keyPrefix}${idx}`;
    switch (tok.type) {
      case 'text':
        return <React.Fragment key={key}>{tok.value}</React.Fragment>;
      case 'bold':
        return <strong key={key} className="font-semibold">{renderTokens(tok.children, `${key}-`)}</strong>;
      case 'italic':
        return <em key={key}>{renderTokens(tok.children, `${key}-`)}</em>;
      case 'code':
        return (
          <code
            key={key}
            className="px-1 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-xs font-mono"
          >
            {tok.value}
          </code>
        );
      case 'link':
        return (
          <a
            key={key}
            href={tok.url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-500 dark:text-blue-400 hover:underline break-all"
          >
            {tok.label}
          </a>
        );
      default:
        return null;
    }
  });
}

/**
 * Render an inline-markdown string as React nodes.
 *
 * Usage:
 *   <p>{renderInlineMarkdown("Some **bold** and *italic* text")}</p>
 */
export function renderInlineMarkdown(text: string): React.ReactNode {
  if (!text) return null;
  const tokens = tokenize(text);
  return <>{renderTokens(tokens)}</>;
}
