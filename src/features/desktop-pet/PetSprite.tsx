/**
 * 桌宠视觉渲染层：
 *  1. `PetSprite`：1:1 复刻 Codeg `PetSprite.tsx`，按 8×9 / 8×11 (192×208) 精灵图逐帧渲染；
 *  2. `BuiltinTangCat`：零依赖内置像素风「锐唐小蓝猫」SVG 动态精灵，完整支持 9 种状态动画，开箱即用。
 */
import { useEffect, useState } from "react";
import clsx from "clsx";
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

/**
 * 内置「锐唐小蓝猫 (TangCat)」动态像素风精灵：
 *  - 根据 `usePetAnimator(state)` 的当前帧实时驱动眨眼、挥手、跳跃、奔跑、敲代码、等待确认、审阅、冒汗等动作
 */
export function BuiltinTangCat({ state, scale, label }: { state: PetState; scale: number; label: string }) {
  const { col, activeState } = usePetAnimator(state);
  const width = Math.round(112 * scale);
  const height = Math.round(120 * scale);

  const isBlink = activeState === "idle" && (col === 2 || col === 3);
  const isBounce =
    activeState === "jumping"
      ? col % 2 === 1
      : activeState === "running" || activeState === "running_left" || activeState === "running_right"
        ? col % 2 === 1
        : false;
  const flipX = activeState === "running_left";
  const waveAngle = activeState === "waving" ? (col % 2 === 0 ? -24 : 18) : 0;
  const tailSwing = col % 2 === 0 ? -10 : 12;

  return (
    <div
      role="img"
      aria-label={label}
      className={clsx(styles.builtinCatWrap, isBounce && styles.builtinCatBounce)}
      style={{ width: `${width}px`, height: `${height}px` }}
    >
      <svg
        viewBox="0 0 64 68"
        width={width}
        height={height}
        className={styles.builtinCatSvg}
        style={flipX ? { transform: "scaleX(-1)" } : undefined}
      >
        {/* 地面投影 */}
        <ellipse cx="32" cy="63" rx={isBounce ? 14 : 18} ry="3.5" className={styles.catShadow} />

        {/* 尾巴 */}
        <path
          d="M46 47 C55 46, 59 38, 55 31"
          fill="none"
          strokeWidth="5"
          strokeLinecap="round"
          className={styles.catBodyStroke}
          style={{ transformOrigin: "46px 47px", transform: `rotate(${tailSwing}deg)` }}
        />

        {/* 身体（蓝白女仆小猫配色，呼应锐唐阁主题蓝） */}
        <rect x="18" y="34" width="28" height="23" rx="11" className={styles.catBodyFill} />
        <ellipse cx="32" cy="48" rx="9" ry="7" className={styles.catBellyFill} />

        {/* 蓝色领结 */}
        <polygon points="27,37 32,40 27,43" className={styles.catAccentFill} />
        <polygon points="37,37 32,40 37,43" className={styles.catAccentFill} />
        <circle cx="32" cy="40" r="2" className={styles.catHighlightFill} />

        {/* 猫耳 */}
        <polygon points="15,24 18,9 28,17" className={styles.catBodyFill} />
        <polygon points="49,24 46,9 36,17" className={styles.catBodyFill} />
        <polygon points="18,22 20,13 26,18" className={styles.catEarInner} />
        <polygon points="46,22 44,13 38,18" className={styles.catEarInner} />

        {/* 头部 */}
        <rect x="14" y="14" width="36" height="25" rx="12" className={styles.catBodyFill} />

        {/* 腮红 */}
        <ellipse cx="20" cy="30" rx="3" ry="1.8" className={styles.catBlush} />
        <ellipse cx="44" cy="30" rx="3" ry="1.8" className={styles.catBlush} />

        {/* 眼睛（随状态变化） */}
        {activeState === "failed" ? (
          <>
            <path
              d="M21 24 L26 28 M26 24 L21 28"
              strokeWidth="2"
              strokeLinecap="round"
              className={styles.catEyeStroke}
            />
            <path
              d="M38 24 L43 28 M43 24 L38 28"
              strokeWidth="2"
              strokeLinecap="round"
              className={styles.catEyeStroke}
            />
          </>
        ) : activeState === "jumping" || activeState === "waving" ? (
          <>
            <path
              d="M20 27 Q23.5 22 27 27"
              fill="none"
              strokeWidth="2.2"
              strokeLinecap="round"
              className={styles.catEyeStroke}
            />
            <path
              d="M37 27 Q40.5 22 44 27"
              fill="none"
              strokeWidth="2.2"
              strokeLinecap="round"
              className={styles.catEyeStroke}
            />
          </>
        ) : isBlink ? (
          <>
            <line
              x1="20"
              y1="26"
              x2="27"
              y2="26"
              strokeWidth="2"
              strokeLinecap="round"
              className={styles.catEyeStroke}
            />
            <line
              x1="37"
              y1="26"
              x2="44"
              y2="26"
              strokeWidth="2"
              strokeLinecap="round"
              className={styles.catEyeStroke}
            />
          </>
        ) : (
          <>
            <circle cx="23.5" cy="25.5" r="3" className={styles.catEyeFill} />
            <circle cx="40.5" cy="25.5" r="3" className={styles.catEyeFill} />
            <circle cx="24.5" cy="24.5" r="1.1" className={styles.catSparkleFill} />
            <circle cx="41.5" cy="24.5" r="1.1" className={styles.catSparkleFill} />
          </>
        )}

        {/* 猫嘴 */}
        <path
          d={activeState === "failed" ? "M29 33 Q32 30 35 33" : "M28 31 Q30 33.5 32 31 Q34 33.5 36 31"}
          fill="none"
          strokeWidth="1.6"
          strokeLinecap="round"
          className={styles.catEyeStroke}
        />

        {/* 左右爪子 */}
        <ellipse
          cx="18"
          cy="44"
          rx="4"
          ry="3.5"
          className={styles.catPawFill}
          style={
            activeState === "waving"
              ? { transformOrigin: "21px 44px", transform: `rotate(${waveAngle}deg)` }
              : undefined
          }
        />
        <ellipse cx="46" cy="44" rx="4" ry="3.5" className={styles.catPawFill} />

        {/* 小脚 */}
        <ellipse cx="25" cy="58" rx="4.5" ry="3" className={styles.catPawFill} />
        <ellipse cx="39" cy="58" rx="4.5" ry="3" className={styles.catPawFill} />

        {/* 状态专属道具/特效 */}
        {activeState === "running" && (
          <g>
            <rect x="21" y="45" width="22" height="10" rx="2" className={styles.catLaptopFill} />
            <circle cx="32" cy="50" r="1.6" className={styles.catSparkleFill} />
          </g>
        )}
        {activeState === "waiting" && (
          <g>
            <circle cx="52" cy="14" r="7" className={styles.catWarnFill} />
            <text x="52" y="17.5" textAnchor="middle" fontSize="10" fontWeight="700" fill="white">
              !
            </text>
          </g>
        )}
        {activeState === "review" && (
          <g>
            <circle cx="52" cy="15" r="6.5" className={styles.catAccentFill} />
            <path d="M49 15 L51.2 17.2 L55.5 12.8" fill="none" stroke="white" strokeWidth="1.8" strokeLinecap="round" />
          </g>
        )}
      </svg>
    </div>
  );
}
