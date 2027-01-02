// SPDX-License-Identifier: Apache-2.0
import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { parseMini, type Block, type Inline } from './miniMarkdown';
import { safeText } from './safeText';

function Inlines({ inline }: { inline: readonly Inline[] }) {
  return (
    <>
      {inline.map((n, i) =>
        n.kind === 'code' ? (
          <code key={i} className="fr-mono fd-inline-code">
            {n.text}
          </code>
        ) : (
          n.text
        ),
      )}
    </>
  );
}

/**
 * One block of an answer, as text elements only. It is redone only when its source changed, so while an
 * answer streams the blocks above the one being written stay as they are (the parse makes new objects every
 * time; `raw` is what tells a changed block from an unchanged one).
 */
export const BlockView = memo(
  function BlockView({ block, codeLabel }: { block: Block; codeLabel: string }) {
    switch (block.kind) {
      case 'paragraph':
        return (
          <p className="fd-para">
            <Inlines inline={block.inline} />
          </p>
        );
      case 'list':
        return (
          <ul className="fd-list" data-continued={block.continued ? 'true' : undefined}>
            {block.items.map((item, i) => (
              <li key={i}>
                <Inlines inline={item} />
              </li>
            ))}
          </ul>
        );
      case 'code':
        // A code block that is wider than the column scrolls inside itself, and can be reached by keyboard.
        // The text after the opening fence (the language) is not kept: it is not shown, not put in an
        // attribute and not used to colour anything.
        return (
          <pre
            className="fd-codeblock"
            tabIndex={0}
            role="group"
            aria-label={codeLabel}
            data-open={block.open ? 'true' : undefined}
          >
            <code className="fr-mono">{block.text}</code>
          </pre>
        );
    }
  },
  (a, b) =>
    a.codeLabel === b.codeLabel && a.block.kind === b.block.kind && a.block.raw === b.block.raw,
);

/**
 * What the model wrote, as text. The text is cleaned again here (see safeText), then split into the blocks of
 * D18: paragraphs, bullets, fenced code, inline code. Everything else, links and images and HTML included,
 * is shown as the characters it is. It sits in the body of an answer entry, which gives it Operator ink.
 */
export function AnswerText({ text }: { text: string }) {
  const { t } = useTranslation();
  const blocks = useMemo(() => parseMini(safeText(text)), [text]);
  const codeLabel = t('ledger.code');
  return (
    <>
      {blocks.map((b) => (
        <BlockView key={b.key} block={b} codeLabel={codeLabel} />
      ))}
    </>
  );
}
