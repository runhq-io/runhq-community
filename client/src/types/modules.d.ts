/**
 * Type declarations for third-party modules without types
 */

declare module 'react-markdown' {
  import { ComponentType, ReactNode } from 'react';

  export interface ReactMarkdownProps {
    children: string;
    remarkPlugins?: Array<unknown>;
    rehypePlugins?: Array<unknown>;
    components?: Record<string, ComponentType<{ children?: ReactNode; href?: string; [key: string]: unknown }>>;
    className?: string;
  }

  const ReactMarkdown: ComponentType<ReactMarkdownProps>;
  export default ReactMarkdown;
}

declare module 'remark-gfm' {
  const remarkGfm: unknown;
  export default remarkGfm;
}

declare module '@xterm/xterm' {
  export class Terminal {
    constructor(options?: {
      cursorBlink?: boolean;
      cursorStyle?: 'block' | 'underline' | 'bar';
      fontSize?: number;
      fontFamily?: string;
      lineHeight?: number;
      scrollback?: number;
      allowProposedApi?: boolean;
      theme?: {
        background?: string;
        foreground?: string;
        cursor?: string;
        cursorAccent?: string;
        selection?: string;
        selectionBackground?: string;
        selectionForeground?: string;
        selectionInactiveBackground?: string;
        black?: string;
        red?: string;
        green?: string;
        yellow?: string;
        blue?: string;
        magenta?: string;
        cyan?: string;
        white?: string;
        brightBlack?: string;
        brightRed?: string;
        brightGreen?: string;
        brightYellow?: string;
        brightBlue?: string;
        brightMagenta?: string;
        brightCyan?: string;
        brightWhite?: string;
      };
      scrollback?: number;
      allowTransparency?: boolean;
      convertEol?: boolean;
    });
    open(container: HTMLElement): void;
    dispose(): void;
    write(data: string): void;
    writeln(data: string): void;
    clear(): void;
    reset(): void;
    focus(): void;
    blur(): void;
    resize(cols: number, rows: number): void;
    loadAddon(addon: { activate: (terminal: Terminal) => void; dispose: () => void }): void;
    onData(callback: (data: string) => void): { dispose: () => void };
    onResize(callback: (size: { cols: number; rows: number }) => void): { dispose: () => void };
    cols: number;
    rows: number;
    element: HTMLElement | null;
  }
}

declare module '@xterm/addon-fit' {
  import type { Terminal } from '@xterm/xterm';

  export class FitAddon {
    activate(terminal: Terminal): void;
    dispose(): void;
    fit(): void;
    proposeDimensions(): { cols: number; rows: number } | undefined;
  }
}

declare module '@xterm/addon-webgl' {
  import type { Terminal } from '@xterm/xterm';

  export class WebglAddon {
    constructor(preserveDrawingBuffer?: boolean);
    activate(terminal: Terminal): void;
    dispose(): void;
    /** Fires once a lost WebGL context has not been restored within 3s. */
    onContextLoss(listener: () => void): { dispose(): void };
  }
}

declare module 'react-resizable-panels' {
  import { ComponentType, ReactNode, CSSProperties } from 'react';

  export interface PanelGroupProps {
    autoSaveId?: string;
    children?: ReactNode;
    className?: string;
    direction?: 'horizontal' | 'vertical';
    id?: string;
    onLayout?: (sizes: number[]) => void;
    storage?: object;
    style?: CSSProperties;
    tagName?: keyof JSX.IntrinsicElements;
  }

  export interface PanelProps {
    children?: ReactNode;
    className?: string;
    collapsedSize?: number;
    collapsible?: boolean;
    defaultSize?: number;
    id?: string;
    maxSize?: number;
    minSize?: number;
    onCollapse?: () => void;
    onExpand?: () => void;
    onResize?: (size: number) => void;
    order?: number;
    style?: CSSProperties;
    tagName?: keyof JSX.IntrinsicElements;
  }

  export interface PanelResizeHandleProps {
    children?: ReactNode;
    className?: string;
    disabled?: boolean;
    id?: string;
    onDragging?: (isDragging: boolean) => void;
    style?: CSSProperties;
    tagName?: keyof JSX.IntrinsicElements;
  }

  export const PanelGroup: ComponentType<PanelGroupProps>;
  export const Panel: ComponentType<PanelProps>;
  export const PanelResizeHandle: ComponentType<PanelResizeHandleProps>;

  // Aliases used in main app
  export { PanelGroup as Group };
  export { PanelResizeHandle as Separator };
}
