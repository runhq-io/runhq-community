/**
 * AgentSprite - Animated sprite for agents
 *
 * Supports multiple character spritesheets with 5 rows:
 * - Row 0 (standby): completed task, waiting for next
 * - Row 1 (working): actively working
 * - Row 2 (idle): app just started, no interaction yet
 * - Row 3 (needs help): needs user assistance
 * - Row 4 (monitoring): observing/monitoring
 *
 * Frame counts are auto-detected by analyzing transparent pixels.
 */

import React from 'react';
import botSpritesheet from '../assets/bot.png';
import dogSpritesheet from '../assets/dog.png';
import fishSpritesheet from '../assets/fish.png';
import lobsterSpritesheet from '../assets/lobster.png';
import manSpritesheet from '../assets/man.png';
import witchSpritesheet from '../assets/witch.png';
import womanSpritesheet from '../assets/woman.png';
import type { AgentCharacter } from '@runhq/server-protocol';

// Row assignments for animations
const ANIMATION_ROWS = {
  standby: 0,
  working: 1,
  idle: 2,
  needsHelp: 3,
  monitoring: 4,
} as const;

const DEFAULT_NUM_ROWS = 5;

// Character sprite configurations
const CHARACTER_CONFIGS: Record<string, {
  spritesheet: string;
  frameWidth: number;
  frameHeight: number;
  maxColumns: number; // Maximum possible columns to check
  numRows?: number;   // Number of rows (defaults to 5)
}> = {
  bot: {
    spritesheet: botSpritesheet,
    frameWidth: 26,
    frameHeight: 26,
    maxColumns: 9,
  },
  dog: {
    spritesheet: dogSpritesheet,
    frameWidth: 31,
    frameHeight: 23,
    maxColumns: 10,
  },
  fish: {
    spritesheet: fishSpritesheet,
    frameWidth: 35,
    frameHeight: 26,
    maxColumns: 10,
    numRows: 3,  // Only 3 rows: standby, working, idle
  },
  lobster: {
    spritesheet: lobsterSpritesheet,
    frameWidth: 31,
    frameHeight: 25,
    maxColumns: 6,
    numRows: 3,  // Only 3 rows: standby, working, idle
  },
  man: {
    spritesheet: manSpritesheet,
    frameWidth: 34,
    frameHeight: 27,
    maxColumns: 10,
  },
  witch: {
    spritesheet: witchSpritesheet,
    frameWidth: 44,
    frameHeight: 28,
    maxColumns: 8,
  },
  woman: {
    spritesheet: womanSpritesheet,
    frameWidth: 23,
    frameHeight: 24,
    maxColumns: 6,
  },
  // Legacy alias
  worker: {
    spritesheet: botSpritesheet,
    frameWidth: 26,
    frameHeight: 26,
    maxColumns: 9,
  },
};

const DEFAULT_CHARACTER = 'bot';
const ANIMATION_SPEED = 150; // ms per frame

// Cache for detected frame counts per spritesheet
export const frameCountCache = new Map<string, number[]>();

/**
 * Analyze a spritesheet to detect non-transparent frames per row.
 * Returns an array where index = row, value = number of valid frames.
 */
export async function detectFrameCounts(
  spritesheetUrl: string,
  frameWidth: number,
  frameHeight: number,
  maxColumns: number,
  numRows: number
): Promise<number[]> {
  // Check cache first
  const cached = frameCountCache.get(spritesheetUrl);
  if (cached) return cached;

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');

      if (!ctx) {
        // Fallback: assume all columns are valid
        const fallback = Array(numRows).fill(maxColumns);
        frameCountCache.set(spritesheetUrl, fallback);
        resolve(fallback);
        return;
      }

      ctx.drawImage(img, 0, 0);
      const frameCounts: number[] = [];

      for (let row = 0; row < numRows; row++) {
        let validFrames = 0;

        for (let col = 0; col < maxColumns; col++) {
          const x = col * frameWidth;
          const y = row * frameHeight;

          // Check if this frame has any non-transparent pixels
          const imageData = ctx.getImageData(x, y, frameWidth, frameHeight);
          const pixels = imageData.data;

          let hasContent = false;
          // Check alpha channel (every 4th value starting at index 3)
          for (let i = 3; i < pixels.length; i += 4) {
            if (pixels[i] > 0) {
              hasContent = true;
              break;
            }
          }

          if (hasContent) {
            validFrames = col + 1; // Update to include this column
          }
        }

        // Ensure at least 1 frame per row
        frameCounts.push(Math.max(1, validFrames));
      }

      frameCountCache.set(spritesheetUrl, frameCounts);
      resolve(frameCounts);
    };

    img.onerror = () => {
      // Fallback on error
      const fallback = Array(numRows).fill(maxColumns);
      frameCountCache.set(spritesheetUrl, fallback);
      resolve(fallback);
    };

    img.src = spritesheetUrl;
  });
}

interface AgentSpriteProps {
  status: 'idle' | 'working' | 'needs_help' | 'completed' | 'monitoring' | 'standby';
  character?: AgentCharacter | null;
  size?: number;
  className?: string;
}

// Map status to animation row, clamping to available rows
function getAnimationRow(status: AgentSpriteProps['status'], numRows: number): number {
  let row: number;
  switch (status) {
    case 'working':
      row = ANIMATION_ROWS.working;
      break;
    case 'needs_help':
      row = ANIMATION_ROWS.needsHelp;
      break;
    case 'monitoring':
      row = ANIMATION_ROWS.monitoring;
      break;
    case 'completed':
    case 'standby':
      row = ANIMATION_ROWS.standby;
      break;
    case 'idle':
    default:
      row = ANIMATION_ROWS.idle;
      break;
  }
  // Clamp to available rows (for sprites with fewer than 5 rows)
  // If requested row >= numRows, fall back to working (row 1) or idle (row 2)
  if (row >= numRows) {
    row = Math.min(ANIMATION_ROWS.working, numRows - 1);
  }
  return row;
}

export const AgentSprite: React.FC<AgentSpriteProps> = ({
  status,
  character,
  size = 24,
  className = ''
}) => {
  const [frame, setFrame] = React.useState(0);
  const [frameCounts, setFrameCounts] = React.useState<number[] | null>(null);

  // Get character config (fallback to default if not found)
  const charKey = character || DEFAULT_CHARACTER;
  const config = CHARACTER_CONFIGS[charKey] || CHARACTER_CONFIGS[DEFAULT_CHARACTER];
  const numRows = config.numRows ?? DEFAULT_NUM_ROWS;

  // Get animation row for current status
  const animationRow = getAnimationRow(status, numRows);

  // Detect frame counts on mount
  React.useEffect(() => {
    detectFrameCounts(
      config.spritesheet,
      config.frameWidth,
      config.frameHeight,
      config.maxColumns,
      numRows
    ).then(setFrameCounts);
  }, [config.spritesheet, config.frameWidth, config.frameHeight, config.maxColumns, numRows]);

  // Get frame count for current animation row
  const frameCount = frameCounts?.[animationRow] ?? 1;

  // Animate through frames
  React.useEffect(() => {
    if (frameCount <= 1) {
      setFrame(0);
      return;
    }

    const interval = setInterval(() => {
      setFrame((prev) => (prev + 1) % frameCount);
    }, ANIMATION_SPEED);

    return () => clearInterval(interval);
  }, [frameCount]);

  // Reset frame when status changes
  React.useEffect(() => {
    setFrame(0);
  }, [status]);

  // Calculate scale to fit the requested size while maintaining aspect ratio
  const maxDimension = Math.max(config.frameWidth, config.frameHeight);
  const scale = size / maxDimension;

  // Calculate actual display dimensions
  const displayWidth = config.frameWidth * scale;
  const displayHeight = config.frameHeight * scale;

  return (
    <div
      className={`agent-sprite ${className}`}
      draggable={false}
      style={{
        width: displayWidth,
        height: displayHeight,
        overflow: 'hidden',
        imageRendering: 'pixelated',
        flexShrink: 0,
      }}
    >
      <div
        draggable={false}
        style={{
          width: config.frameWidth,
          height: config.frameHeight,
          backgroundImage: `url(${config.spritesheet})`,
          backgroundPosition: `-${frame * config.frameWidth}px -${animationRow * config.frameHeight}px`,
          backgroundRepeat: 'no-repeat',
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
        }}
      />
    </div>
  );
};

export default AgentSprite;
