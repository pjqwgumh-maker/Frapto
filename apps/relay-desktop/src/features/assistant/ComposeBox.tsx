// SPDX-License-Identifier: Apache-2.0
import { Button, controlClass } from '@frapto/ui';
import { useId, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_QUESTION_CHARS } from './useAssistant';

/**
 * The question box. Enter is a new line (Japanese input confirms its text with Enter); Ctrl or Cmd
 * with Enter asks for the review. Nothing is sent from here: the review step comes next.
 */
export function ComposeBox(p: {
  value: string;
  onChange(v: string): void;
  onSubmit(): void;
  inputRef: Ref<HTMLTextAreaElement>;
  offline: boolean;
  needRoute: boolean;
  /** What a question that a screen put in the box is about (until the person edits it). */
  scopeNote?: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const hint = `${id}-hint`;
  const why = `${id}-why`;
  const blocked = p.offline || p.needRoute;
  return (
    <form
      className="as-compose"
      onSubmit={(e) => {
        e.preventDefault();
        if (!blocked) p.onSubmit();
      }}
    >
      <label htmlFor={id} className="as-compose__label">
        {t('assistant.compose.label')}
      </label>
      <textarea
        id={id}
        ref={p.inputRef}
        className={`${controlClass} as-compose__input`}
        rows={3}
        maxLength={MAX_QUESTION_CHARS}
        value={p.value}
        disabled={p.offline}
        aria-describedby={`${hint}${blocked ? ` ${why}` : ''}`}
        onChange={(e) => p.onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (!blocked) p.onSubmit();
          }
        }}
      />
      <p id={hint} className="as-note">
        {t('assistant.compose.hint')}
      </p>
      {p.scopeNote && <p className="as-note">{p.scopeNote}</p>}
      {blocked && (
        <p id={why} className="as-note">
          {p.offline ? t('assistant.compose.offline') : t('assistant.compose.needRoute')}
        </p>
      )}
      <Button variant="primary" type="submit" disabled={blocked || p.value.trim() === ''}>
        {t('assistant.compose.submit')}
      </Button>
    </form>
  );
}
