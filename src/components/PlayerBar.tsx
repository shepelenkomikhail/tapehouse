import type { PlayerState } from "../hooks/usePlayer";
import { formatDuration } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { Icon } from "./Icon";

interface PlayerBarProps {
  state: PlayerState;
  favourite: boolean;
  onToggle: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onSeek: (seconds: number) => void;
  onShuffle: () => void;
  onFavourite: () => void;
  /** Opens the full player: the queue, sharing and more. */
  onOpen: () => void;
}

export function PlayerBar({ state, favourite, onToggle, onNext, onPrevious, onSeek, onShuffle, onFavourite, onOpen }: PlayerBarProps) {
  const { t } = useI18n();
  if (!state.track) {
    return null;
  }

  const duration = Math.max(state.duration || state.track.durationSec, 1);
  const progress = Math.min(state.time / duration, 1);

  return (
    <section className="player" aria-label={t("player.label")}>
      <input
        className="player__seek"
        type="range"
        min={0}
        max={duration}
        step={1}
        value={Math.min(state.time, duration)}
        onChange={(event) => onSeek(Number(event.target.value))}
        aria-label={t("player.seek")}
        style={{ "--progress": `${progress * 100}%` } as React.CSSProperties}
      />
      <div className="player__row">
        <button className="player__text" type="button" onClick={onOpen} aria-label={t("player.open")} title={t("player.open")}>
          <strong>{state.track.title}</strong>
          <span>
            {state.track.performer} · {formatDuration(state.time)} / {formatDuration(duration)}
          </span>
        </button>
        <div className="player__controls">
          <button
            className={`icon-button heart-button${favourite ? " heart-button--on" : ""}`}
            type="button"
            aria-label={t(favourite ? "fav.remove" : "fav.add")}
            aria-pressed={favourite}
            title={t(favourite ? "fav.remove" : "fav.add")}
            onClick={onFavourite}
          >
            <Icon name={favourite ? "heartFilled" : "heart"} size={20} />
          </button>
          <button
            className={`icon-button shuffle-button player__shuffle${state.shuffle ? " shuffle-button--on" : ""}`}
            type="button"
            aria-label={t("player.shuffle")}
            aria-pressed={state.shuffle}
            title={t("player.shuffleHint")}
            onClick={onShuffle}
          >
            <Icon name="shuffle" size={18} />
          </button>
          <button className="icon-button" type="button" aria-label={t("player.prev")} onClick={onPrevious}>
            <Icon name="prev" />
          </button>
          <button
            className={`play-button${state.buffering ? " play-button--busy" : ""}`}
            type="button"
            aria-label={state.playing ? t("player.pause") : t("player.play")}
            onClick={onToggle}
          >
            <Icon name={state.playing ? "pause" : "play"} size={22} />
          </button>
          <button className="icon-button" type="button" aria-label={t("player.next")} onClick={onNext}>
            <Icon name="next" />
          </button>
          <button className="icon-button player__queue" type="button" aria-label={t("player.queue")} title={t("player.queue")} onClick={onOpen}>
            <Icon name="queue" size={20} />
          </button>
        </div>
      </div>
    </section>
  );
}
