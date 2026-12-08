/**
 * 桌宠视觉渲染层：`PetSprite` 按 8×9 / 8×11 (192×208) 精灵图逐帧渲染（对齐 Codeg `PetSprite.tsx`）。
 */
import { useEffect, useState } from "react";
import {
  SPRITE_FRAME_HEIGHT,
  SPRITE_FRAME_WIDTH,
  backgroundPositionFor,
  spriteBackgroundSize,
  spriteRowsFromHeight,
  usePetAnimator,
  type PetState,
} from "./animation";
import styles from "./DesktopPet.module.css";

export function PetSprite({
  spritesheetUrl,
  state,
  scale,
  label,
}: {
  spritesheetUrl: string;
  state: PetState;
  scale: number;
  label: string;
}) {
  const { row, col } = usePetAnimator(state);
  const [naturalHeight, setNaturalHeight] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (alive) setNaturalHeight(img.naturalHeight);
    };
    img.src = spritesheetUrl;
    return () => {
      alive = false;
    };
  }, [spritesheetUrl]);

  const rows = spriteRowsFromHeight(naturalHeight);
  const width = Math.round(SPRITE_FRAME_WIDTH * scale);
  const height = Math.round(SPRITE_FRAME_HEIGHT * scale);

  return (
    <div
      role="img"
      aria-label={label}
      className={styles.spriteCanvas}
      style={{
        width: `${width}px`,
        height: `${height}px`,
        backgroundImage: `url("${spritesheetUrl}")`,
        backgroundRepeat: "no-repeat",
        backgroundSize: spriteBackgroundSize(rows),
        backgroundPosition: backgroundPositionFor(row, col, rows),
      }}
    />
  );
}
