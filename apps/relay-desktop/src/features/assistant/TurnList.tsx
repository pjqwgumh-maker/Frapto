// SPDX-License-Identifier: Apache-2.0
import { Button, Slip } from '@frapto/ui';
import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';
import type { Block, ParsedReply, Proposal } from './reply/parse';
import type { Turn } from './useAssistant';

type Group =
  { kind: 'slip'; blocks: Block[] } | { kind: 'proposal'; block: Block; proposal: Proposal };

/** Plain text and code stay together in one slip; each proposal is its own slip, in reading order. */
function groups(parsed: ParsedReply): Group[] {
  const out: Group[] = [];
  let run: Block[] = [];
  const flush = () => {
    if (run.length > 0) out.push({ kind: 'slip', blocks: run });
    run = [];
  };
  for (const b of parsed.blocks) {
    const proposal =
      b.kind === 'code' && b.proposal !== undefined
        ? parsed.proposals.find((q) => q.id === b.proposal)
        : undefined;
    if (proposal) {
      flush();
      out.push({ kind: 'proposal', block: b, proposal });
    } else run.push(b);
  }
  flush();
  return out;
}

/** Everything below is text: a model's words are never markup, a link or an image. */
function Code({ text }: { text: string }) {
  const { t } = useTranslation();
  return (
    <pre className="as-code" tabIndex={0} role="group" aria-label={t('assistant.code.label')}>
      <code>{text}</code>
    </pre>
  );
}

function Blocks({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((b, i) =>
        b.kind === 'text' ? (
          <p key={i} className="as-text">
            {b.text}
          </p>
        ) : (
          <Code key={i} text={b.text} />
        ),
      )}
    </>
  );
}

function ProposalSlip(p: {
  block: Block;
  proposal: Proposal;
  onReview?: ((toml: string) => void) | undefined;
}) {
  const { t, i18n } = useTranslation();
  const v = p.proposal.verdict;
  if (!v.ok) {
    const key = `assistant.proposal.reject.${v.reason}`;
    return (
      <Slip speaker="proposal" label={t('assistant.stamp.proposal')}>
        <p className="as-text">{t('assistant.proposal.rejected')}</p>
        <p className="as-text">
          {i18n.exists(key) ? t(key) : t('assistant.error.unexpected.title')}
        </p>
      </Slip>
    );
  }
  return (
    <Slip speaker="proposal" label={t('assistant.stamp.proposal')}>
      <Code text={p.block.kind === 'code' ? p.block.text : ''} />
      <p className="as-note">{t('assistant.proposal.note')}</p>
      <Button
        variant="secondary"
        disabled={p.onReview === undefined}
        onClick={() => p.onReview?.(p.proposal.toml)}
      >
        {t('assistant.proposal.review')}
      </Button>
      {p.onReview === undefined && <p className="as-note">{t('assistant.proposal.unavailable')}</p>}
    </Slip>
  );
}

function Reply(p: {
  parsed: ParsedReply;
  groupRef?: Ref<HTMLDivElement> | undefined;
  onReview?: ((toml: string) => void) | undefined;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="as-reply"
      role="group"
      aria-label={t('assistant.reply.group')}
      tabIndex={-1}
      ref={p.groupRef}
    >
      {groups(p.parsed).map((g, i) =>
        g.kind === 'slip' ? (
          <Slip key={i} speaker="assistant" label={t('assistant.stamp')}>
            <Blocks blocks={g.blocks} />
          </Slip>
        ) : (
          <ProposalSlip key={i} block={g.block} proposal={g.proposal} onReview={p.onReview} />
        ),
      )}
      {p.parsed.hazards > 0 && <p className="as-note">{t('assistant.reply.hazards')}</p>}
      {p.parsed.truncated && <p className="as-note">{t('assistant.reply.truncated')}</p>}
    </div>
  );
}

/**
 * The conversation. The person's own words are a plain right-aligned line, not a slip; only what the
 * model wrote goes into a slip, so the two can never be taken for each other.
 */
export function TurnList(p: {
  turns: Turn[];
  lastReplyRef: Ref<HTMLDivElement>;
  onReviewProposal?: ((toml: string) => void) | undefined;
}) {
  const { t } = useTranslation();
  const last = p.turns.length - 1;
  return (
    <ol className="as-turns" aria-label={t('assistant.turns.label')}>
      {p.turns.map((turn, i) => (
        <li key={i} className={turn.role === 'user' ? 'as-turn as-turn--me' : 'as-turn'}>
          {turn.role === 'user' ? (
            <>
              <span className="as-me__who">{t('assistant.you')}</span>
              <p className="as-me__text">{turn.text}</p>
            </>
          ) : (
            <Reply
              parsed={turn.parsed}
              groupRef={i === last ? p.lastReplyRef : undefined}
              onReview={p.onReviewProposal}
            />
          )}
        </li>
      ))}
    </ol>
  );
}
