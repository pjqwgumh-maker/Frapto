// SPDX-License-Identifier: Apache-2.0
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { TargetJack } from './TargetJack';

type JackProps = Omit<ComponentProps<typeof TargetJack>, 'edit'>;

/**
 * A target you can reorder: by its handle with the pointer, or with Space, the
 * arrow keys and Space again (dnd-kit's KeyboardSensor), or with the up and down
 * buttons. The handle is the only part that starts a drag, so the buttons and
 * the text stay clickable.
 */
export function SortableJack(
  p: JackProps & {
    sid: string;
    index: number;
    total: number;
    disabled: boolean;
    reduced: boolean;
    problems: string[];
    onMove(from: number, to: number): void;
    onRemove(index: number): void;
  },
) {
  const { sid, index, total, disabled, reduced, problems, onMove, onRemove, ...jack } = p;
  const { t } = useTranslation();
  const s = useSortable({
    id: sid,
    attributes: { roleDescription: t('routes.dnd.roledescription') },
    disabled,
    transition: reduced ? null : { duration: 200, easing: 'cubic-bezier(0.3, 0.7, 0.2, 1)' },
  });
  return (
    <TargetJack
      {...jack}
      edit={{
        sid,
        index,
        total,
        disabled,
        problems,
        setNodeRef: s.setNodeRef,
        setHandleRef: s.setActivatorNodeRef,
        style: {
          transform: CSS.Transform.toString(s.transform) ?? '',
          transition: s.transition ?? '',
        },
        dragging: s.isDragging,
        handle: { ...s.attributes, ...s.listeners },
        onUp: () => onMove(index, index - 1),
        onDown: () => onMove(index, index + 1),
        onRemove: () => onRemove(index),
      }}
    />
  );
}
