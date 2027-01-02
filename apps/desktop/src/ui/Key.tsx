// SPDX-License-Identifier: Apache-2.0

/** The two glyphs are different forms, so the key reads without colour: a return arrow, or a filled square. */
function Glyph({ kind }: { kind: 'send' | 'disconnect' }) {
  return (
    <svg
      className="fd-key__glyph"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      data-glyph={kind === 'send' ? 'return' : 'stop'}
    >
      {kind === 'send' ? (
        <path
          d="M12 2.5v5H3.5M6.5 4 3.5 7.5l3 3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
        />
      ) : (
        <rect x="2.5" y="2.5" width="9" height="9" fill="currentColor" />
      )}
    </svg>
  );
}

/**
 * The key at the end of the composer. While nothing is running it sends; while an answer is running the same
 * place holds the disconnect key. `hint` is what pressing it does not do (it stops waiting; the relay may go
 * on): it joins the accessible name after the visible word, so the name still starts with what is on screen.
 */
export function Key(p: {
  kind: 'send' | 'disconnect';
  disabled?: boolean;
  onPress: () => void;
  label: string;
  hint?: string;
}) {
  return (
    <button
      type="button"
      className="fd-key"
      data-kind={p.kind}
      disabled={p.disabled}
      aria-label={p.hint ? `${p.label}. ${p.hint}` : undefined}
      onClick={p.onPress}
    >
      <Glyph kind={p.kind} />
      <span className="fd-key__word">{p.label}</span>
    </button>
  );
}
