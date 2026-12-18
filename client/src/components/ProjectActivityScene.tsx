import React, { useState, useRef, useEffect, useCallback } from 'react';
import type { Project, Todo, Job, AgentEntity } from '@runhq/server-protocol';
import { useJobsByProject } from '@runhq/ui';
import { useAgentEntityList } from '@runhq/ui';
import { useTodosByProject } from '../stores/todoStore';
import { detectFrameCounts, frameCountCache } from './AgentSprite';
import { Fish } from 'lucide-react';

import botSpritesheet from '../assets/bot.png';
import dogSpritesheet from '../assets/dog.png';
import fishSpritesheet from '../assets/fish.png';
import lobsterSpritesheet from '../assets/lobster.png';
import manSpritesheet from '../assets/man.png';
import witchSpritesheet from '../assets/witch.png';
import womanSpritesheet from '../assets/woman.png';

// --- Sprite sheet configs (mirrors AgentSprite.tsx) ---
const SPRITE_CONFIGS: Record<string, {
  src: string;
  frameWidth: number;
  frameHeight: number;
  maxColumns: number;
  numRows: number;
}> = {
  bot: { src: botSpritesheet, frameWidth: 26, frameHeight: 26, maxColumns: 9, numRows: 5 },
  dog: { src: dogSpritesheet, frameWidth: 31, frameHeight: 23, maxColumns: 10, numRows: 5 },
  fish: { src: fishSpritesheet, frameWidth: 35, frameHeight: 26, maxColumns: 10, numRows: 3 },
  lobster: { src: lobsterSpritesheet, frameWidth: 31, frameHeight: 25, maxColumns: 6, numRows: 3 },
  man: { src: manSpritesheet, frameWidth: 34, frameHeight: 27, maxColumns: 10, numRows: 5 },
  witch: { src: witchSpritesheet, frameWidth: 44, frameHeight: 28, maxColumns: 8, numRows: 5 },
  woman: { src: womanSpritesheet, frameWidth: 23, frameHeight: 24, maxColumns: 6, numRows: 5 },
};

// Status → animation row mapping
function getAnimRow(status: string, numRows: number): number {
  let row: number;
  switch (status) {
    case 'working': row = 1; break;
    case 'needs_help': row = 3; break;
    case 'monitoring': row = 4; break;
    case 'completed':
    case 'standby': row = 0; break;
    default: row = 2; break; // idle
  }
  if (row >= numRows) row = Math.min(1, numRows - 1);
  return row;
}

// --- Animated character state ---
interface CharState {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  facingLeft: boolean;
  frameIndex: number;
  frameTime: number;
  character: string;
  status: string;
  name: string;
  statusSummary?: string;
}

// Image cache for sprite sheets
const spriteImageCache = new Map<string, HTMLImageElement>();
function loadSpriteImage(src: string): HTMLImageElement {
  let img = spriteImageCache.get(src);
  if (img) return img;
  img = new Image();
  img.src = src;
  spriteImageCache.set(src, img);
  return img;
}

// Frame count cache per character (loaded async)
const charFrameCountsCache = new Map<string, number[]>();

async function ensureFrameCounts(charKey: string): Promise<number[]> {
  const cached = charFrameCountsCache.get(charKey);
  if (cached) return cached;
  const cfg = SPRITE_CONFIGS[charKey] || SPRITE_CONFIGS.bot;
  const agentCached = frameCountCache.get(cfg.src);
  if (agentCached) {
    charFrameCountsCache.set(charKey, agentCached);
    return agentCached;
  }
  const counts = await detectFrameCounts(cfg.src, cfg.frameWidth, cfg.frameHeight, cfg.maxColumns, cfg.numRows);
  charFrameCountsCache.set(charKey, counts);
  return counts;
}

function getFrameCount(charKey: string, row: number): number {
  const counts = charFrameCountsCache.get(charKey);
  if (!counts) return 1;
  return counts[row] || 1;
}

// ============================================================
// AnimatedProject — Canvas-based animated jobs scene
// Exported so DashboardView / TodoView can use it with raw props.
// ============================================================

export const AnimatedProject: React.FC<{
  activeJobs: Job[];
  agents: AgentEntity[];
  todos: Todo[];
  onSelectJob?: (jobId: string) => void;
}> = ({ activeJobs, agents, todos, onSelectJob }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const charsRef = useRef<CharState[]>([]);
  const lastTimeRef = useRef<number>(0);
  const animFrameRef = useRef<number>();
  const [emptyProject, setEmptyProject] = useState(true);

  // Preload frame counts + sprite images on mount
  useEffect(() => {
    for (const [key, cfg] of Object.entries(SPRITE_CONFIGS)) {
      loadSpriteImage(cfg.src);
      ensureFrameCounts(key);
    }
  }, []);

  // Sync sessions → character states
  useEffect(() => {
    const existing = charsRef.current;
    const existingIds = new Set(existing.map(c => c.id));
    const jobIds = new Set(activeJobs.map(s => s.id));

    const kept = existing.filter(c => jobIds.has(c.id));

    for (const job of activeJobs) {
      if (existingIds.has(job.id)) {
        const char = kept.find(c => c.id === job.id);
        if (char) {
          char.status = job.status;
          char.statusSummary = job.statusSummary ?? undefined;
          const todo = job.todoId ? todos.find(t => t.id === job.todoId) : undefined;
          const agent = agents.find(a => a.id === job.agentId);
          char.name = job.name || todo?.title || agent?.name || 'Agent';
        }
        continue;
      }
      const agent = agents.find(a => a.id === job.agentId);
      const todo = job.todoId ? todos.find(t => t.id === job.todoId) : undefined;
      const character = agent?.character || 'bot';
      const bounds = containerRef.current?.getBoundingClientRect();
      const w = bounds?.width || 600;
      const h = bounds?.height || 300;
      kept.push({
        id: job.id,
        x: Math.random() * (w - 100) + 50,
        y: Math.random() * (h - 120) + 40,
        vx: (Math.random() - 0.5) * 50,
        vy: (Math.random() - 0.5) * 25,
        facingLeft: Math.random() < 0.5,
        frameIndex: 0,
        frameTime: 0,
        character,
        status: job.status,
        name: job.name || todo?.title || agent?.name || 'Agent',
        statusSummary: job.statusSummary ?? undefined,
      });
    }

    charsRef.current = kept;
    setEmptyProject(kept.length === 0);
  }, [activeJobs, agents]);

  // Canvas sizing
  useEffect(() => {
    const resize = () => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;
      const rect = container.getBoundingClientRect();
      const dpr = window.devicePixelRatio;
      canvas.width = rect.width * dpr;
      canvas.height = rect.height * dpr;
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  // Animation loop — pure canvas, no React re-renders
  useEffect(() => {
    const animate = (currentTime: number) => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) {
        animFrameRef.current = requestAnimationFrame(animate);
        return;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dt = lastTimeRef.current ? Math.min((currentTime - lastTimeRef.current) / 1000, 0.05) : 0.016;
      lastTimeRef.current = currentTime;

      const dpr = window.devicePixelRatio;
      const w = canvas.width / dpr;
      const h = canvas.height / dpr;
      const chars = charsRef.current;
      const scale = 2.5;

      // Physics
      for (const c of chars) {
        c.x += c.vx * dt;
        c.y += c.vy * dt;

        const cfg = SPRITE_CONFIGS[c.character] || SPRITE_CONFIGS.bot;
        const padX = (cfg.frameWidth * scale) / 2;
        const padY = (cfg.frameHeight * scale) / 2;

        if (c.x < padX) { c.x = padX; c.vx = Math.abs(c.vx) * 0.9; }
        else if (c.x > w - padX) { c.x = w - padX; c.vx = -Math.abs(c.vx) * 0.9; }

        const isLobster = c.character === 'lobster';
        const yMin = isLobster ? Math.max(padY, h * 0.7) : padY + 10;
        if (c.y < yMin) { c.y = yMin; c.vy = Math.abs(c.vy) * 0.9; }
        else if (c.y > h - padY - 40) { c.y = h - padY - 40; c.vy = -Math.abs(c.vy) * 0.9; }

        c.vx += (Math.random() - 0.5) * 2;
        c.vy += (Math.random() - 0.5) * 1;

        const speed = Math.sqrt(c.vx * c.vx + c.vy * c.vy);
        if (speed > 55) { c.vx = (c.vx / speed) * 55; c.vy = (c.vy / speed) * 55; }
        else if (speed < 8 && speed > 0) { c.vx = (c.vx / speed) * 8; c.vy = (c.vy / speed) * 8; }

        if (c.vx < -5) c.facingLeft = true;
        else if (c.vx > 5) c.facingLeft = false;

        c.frameTime += dt;
        if (c.frameTime >= 0.15) {
          c.frameTime = 0;
          const row = getAnimRow(c.status, cfg.numRows);
          const maxFrames = getFrameCount(c.character, row);
          c.frameIndex = (c.frameIndex + 1) % maxFrames;
        }
      }

      // Collisions
      for (let i = 0; i < chars.length; i++) {
        for (let j = i + 1; j < chars.length; j++) {
          const a = chars[i], b = chars[j];
          const dx = b.x - a.x, dy = b.y - a.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist < 60 && dist > 0) {
            const nx = dx / dist, ny = dy / dist;
            const overlap = (60 - dist) / 2;
            a.x -= nx * overlap; a.y -= ny * overlap;
            b.x += nx * overlap; b.y += ny * overlap;
            const dvx = a.vx - b.vx, dvy = a.vy - b.vy;
            const dot = dvx * nx + dvy * ny;
            if (dot > 0) {
              a.vx -= nx * dot * 0.8; a.vy -= ny * dot * 0.8;
              b.vx += nx * dot * 0.8; b.vy += ny * dot * 0.8;
            }
          }
        }
      }

      // --- Canvas draw ---
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = false;

      for (const c of chars) {
        const cfg = SPRITE_CONFIGS[c.character] || SPRITE_CONFIGS.bot;
        const row = getAnimRow(c.status, cfg.numRows);
        const maxFrames = getFrameCount(c.character, row);
        const frameIdx = c.frameIndex % maxFrames;
        const img = spriteImageCache.get(cfg.src);
        if (!img || !img.complete) continue;

        const displayW = cfg.frameWidth * scale;
        const displayH = cfg.frameHeight * scale;

        ctx.save();
        ctx.translate(c.x, c.y);
        if (c.facingLeft) ctx.scale(-1, 1);
        ctx.drawImage(
          img,
          frameIdx * cfg.frameWidth, row * cfg.frameHeight,
          cfg.frameWidth, cfg.frameHeight,
          -displayW / 2, -displayH / 2,
          displayW, displayH
        );
        ctx.restore();

        // Name label
        ctx.save();
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(255,255,255,0.6)';
        ctx.fillText(c.name, c.x, c.y + displayH / 2 + 12);
        ctx.restore();
      }

      animFrameRef.current = requestAnimationFrame(animate);
    };

    animFrameRef.current = requestAnimationFrame(animate);
    return () => { if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current); };
  }, []);

  // Click handler — hit-test characters
  const handleClick = useCallback((e: React.MouseEvent) => {
    const container = containerRef.current;
    if (!container || !onSelectJob) return;
    const rect = container.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const scale = 2.5;

    for (const c of charsRef.current) {
      const cfg = SPRITE_CONFIGS[c.character] || SPRITE_CONFIGS.bot;
      const hw = (cfg.frameWidth * scale) / 2;
      const hh = (cfg.frameHeight * scale) / 2;
      if (mx >= c.x - hw && mx <= c.x + hw && my >= c.y - hh && my <= c.y + hh) {
        onSelectJob(c.id);
        return;
      }
    }
  }, [onSelectJob]);

  return (
    <div
      ref={containerRef}
      className="flex-1 relative overflow-hidden"
      style={{
        background: 'linear-gradient(180deg, #0c4a6e 0%, #0e7490 50%, #155e75 100%)',
        boxShadow: 'inset 0 0 60px rgba(0,0,0,0.3)',
      }}
    >
      {/* Water surface shimmer */}
      <div
        className="absolute top-0 left-0 right-0 h-8 opacity-30 pointer-events-none"
        style={{ background: 'linear-gradient(180deg, rgba(255,255,255,0.3) 0%, transparent 100%)' }}
      />

      {/* Bubbles */}
      <ProjectBubbles />

      {/* Sand/gravel */}
      <div
        className="absolute bottom-0 left-0 right-0 h-12 pointer-events-none"
        style={{ background: 'linear-gradient(180deg, transparent 0%, rgba(194,165,132,0.4) 50%, rgba(161,130,100,0.6) 100%)' }}
      />

      {/* Seaweed */}
      <ProjectSeaweed x={60} height={100} />
      <ProjectSeaweed x={140} height={70} />
      <ProjectSeaweed x="75%" height={90} />
      <ProjectSeaweed x="85%" height={65} />

      {/* Empty state */}
      {emptyProject && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="text-center text-cyan-200/30">
            <Fish className="w-16 h-16 mx-auto mb-3" />
            <p className="text-sm font-medium">No active jobs</p>
            <p className="text-xs mt-1 text-cyan-200/20">Assign an agent to a todo to start</p>
          </div>
        </div>
      )}

      {/* Canvas layer for sprites */}
      <canvas
        ref={canvasRef}
        className="absolute inset-0 z-10 cursor-pointer"
        onClick={handleClick}
      />

      {/* Glass reflection overlay */}
      <div
        className="absolute inset-0 pointer-events-none z-20"
        style={{ background: 'linear-gradient(135deg, rgba(255,255,255,0.08) 0%, transparent 50%)' }}
      />
    </div>
  );
};

// ============================================================
// ProjectActivityScene — data-fetching wrapper over AnimatedProject.
// Used by ProjectView; accepts the top-level {project,isAdmin,onSelectJob}
// contract so callers don't need to pass raw jobs/agents/todos.
// ============================================================

interface Props {
  project: Project;
  isAdmin: boolean;
  onSelectJob?: (jobId: string) => void;
}

export const ProjectActivityScene: React.FC<Props> = ({ project, onSelectJob }) => {
  const jobs = useJobsByProject(project.id);
  const activeJobs = jobs.filter(s => s.status !== 'completed');
  const agents = useAgentEntityList();
  const todos = useTodosByProject(project.id);

  return (
    <AnimatedProject
      activeJobs={activeJobs}
      agents={agents}
      todos={todos}
      onSelectJob={onSelectJob}
    />
  );
};

// --- Bubbles ---

export const ProjectBubbles: React.FC = () => {
  const [bubbles, setBubbles] = useState<{ id: number; x: number; y: number; size: number; speed: number }[]>([]);
  const idRef = useRef(0);

  useEffect(() => {
    const interval = setInterval(() => {
      setBubbles(prev => {
        const next = [...prev];
        if (Math.random() < 0.3) {
          next.push({
            id: idRef.current++,
            x: Math.random() * 100,
            y: 100,
            size: Math.random() * 6 + 2,
            speed: Math.random() * 0.5 + 0.3,
          });
        }
        return next
          .map(b => ({ ...b, y: b.y - b.speed, x: b.x + Math.sin(b.y * 0.1) * 0.2 }))
          .filter(b => b.y > -10);
      });
    }, 50);
    return () => clearInterval(interval);
  }, []);

  return (
    <>
      {bubbles.map(b => (
        <div
          key={b.id}
          className="absolute rounded-full bg-white/20 border border-white/30 pointer-events-none"
          style={{ left: `${b.x}%`, top: `${b.y}%`, width: b.size, height: b.size }}
        />
      ))}
    </>
  );
};

// --- Seaweed ---

export const ProjectSeaweed: React.FC<{ x: number | string; height: number }> = ({ x, height }) => {
  const [sway, setSway] = useState(0);

  useEffect(() => {
    let phase = Math.random() * Math.PI * 2;
    const interval = setInterval(() => {
      phase += 0.05;
      setSway(Math.sin(phase) * 10);
    }, 50);
    return () => clearInterval(interval);
  }, []);

  return (
    <svg
      className="absolute bottom-3 pointer-events-none"
      style={{ left: x }}
      width="30"
      height={height}
      viewBox={`0 0 30 ${height}`}
    >
      <path
        d={`M 15 ${height} Q ${15 + sway * 0.5} ${height * 0.6} ${15 + sway} ${height * 0.3} Q ${15 + sway * 0.7} ${height * 0.1} ${15 + sway * 0.3} 0`}
        stroke="#22c55e"
        strokeWidth="6"
        fill="none"
        strokeLinecap="round"
        opacity={0.6}
      />
    </svg>
  );
};
