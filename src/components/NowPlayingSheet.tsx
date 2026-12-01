import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useState } from "react";
import type { PlayerState, QueueItem } from "../hooks/usePlayer";
import { formatDuration } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { Icon } from "./Icon";
import { Sheet } from "./Sheet";

interface NowPlayingSheetProps {
  state: PlayerState;
  /** Name of the playlist the music comes from. */
  sourceTitle: string;
  favourite: boolean;
  sharing: boolean;
  onFavourite: () => void;
  onShare: () => void;
  onShuffle: () => void;
  onJump: (key: string) => void;
  onReorder: (keys: string[]) => void;
  onRemove: (key: string) => void;
  onClose: () => void;
}

/** Upcoming rows shown at first; long queues show more on request. */
const FIRST_ROWS = 100;

/** The full player: what's playing, its actions, and the queue, which can be reordered. */
export function NowPlayingSheet(props: NowPlayingSheetProps) {
  const { state } = props;
  const { t, count } = useI18n();
  const [limit, setLimit] = useState(FIRST_ROWS);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  if (!state.track) {
    return null;
  }

  const index = state.queue.findIndex((item) => item.key === state.currentKey);
  const upcoming = state.queue.slice(index + 1);
  const shown = upcoming.slice(0, limit);

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) {
      return;
    }
    const keys = state.queue.map((item) => item.key);
    const from = keys.indexOf(String(active.id));
    const to = keys.indexOf(String(over.id));
    if (from >= 0 && to >= 0) {
      props.onReorder(arrayMove(keys, from, to));
    }
  };

  return (
    <Sheet title={state.track.title} subtitle={[state.track.performer, props.sourceTitle].filter(Boolean).join(" · ")} onClose={props.onClose}>
      <div className="now-actions">
        <button
          className={`now-action${props.favourite ? " now-action--on" : ""}`}
          type="button"
          aria-pressed={props.favourite}
          onClick={props.onFavourite}
        >
          <Icon name={props.favourite ? "heartFilled" : "heart"} size={22} />
          <span>{t(props.favourite ? "fav.inFavourites" : "fav.add")}</span>
        </button>
        <button className="now-action" type="button" disabled={props.sharing} onClick={props.onShare}>
          <Icon name="share" size={22} />
          <span>{props.sharing ? t("player.sharing") : t("player.share")}</span>
        </button>
        <button
          className={`now-action${state.shuffle ? " now-action--on" : ""}`}
          type="button"
          aria-pressed={state.shuffle}
          onClick={props.onShuffle}
        >
          <Icon name="shuffle" size={22} />
          <span>{t("player.shuffle")}</span>
        </button>
      </div>

      <h3 className="queue__title">
        {t("queue.upNext")}
        {upcoming.length > 0 ? <small> · {count(upcoming.length, "unit.track")}</small> : null}
      </h3>
      {upcoming.length === 0 ? (
        <p className="muted">{t("queue.empty")}</p>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis, restrictToParentElement]}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={shown.map((item) => item.key)} strategy={verticalListSortingStrategy}>
            <ol className="tracks queue">
              {shown.map((item) => (
                <QueueRow key={item.key} item={item} onJump={props.onJump} onRemove={props.onRemove} />
              ))}
            </ol>
          </SortableContext>
        </DndContext>
      )}
      {upcoming.length > shown.length ? (
        <button className="button queue__more" type="button" onClick={() => setLimit((current) => current + 300)}>
          {t("queue.showMore", { count: upcoming.length - shown.length })}
        </button>
      ) : null}
    </Sheet>
  );
}

function QueueRow({ item, onJump, onRemove }: { item: QueueItem; onJump: (key: string) => void; onRemove: (key: string) => void }) {
  const { t } = useI18n();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: item.key });
  const { track } = item;
  return (
    <li
      ref={setNodeRef}
      className={`track${isDragging ? " track--dragging" : ""}`}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <button
        ref={setActivatorNodeRef}
        className="track__handle"
        type="button"
        aria-label={t("track.move", { title: track.title })}
        {...attributes}
        {...listeners}
      >
        <Icon name="drag" size={18} />
      </button>
      <button className="track__main" type="button" onClick={() => onJump(item.key)}>
        <span className="track__text">
          <span className="track__title">{track.title}</span>
          <span className="track__artist">{track.performer}</span>
        </span>
        <span className="track__time">{track.durationSec ? formatDuration(track.durationSec) : ""}</span>
      </button>
      <button
        className="icon-button"
        type="button"
        aria-label={t("queue.remove", { title: track.title })}
        title={t("queue.remove", { title: track.title })}
        onClick={() => onRemove(item.key)}
      >
        <Icon name="close" size={18} />
      </button>
    </li>
  );
}
