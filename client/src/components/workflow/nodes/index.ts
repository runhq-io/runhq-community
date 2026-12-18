import { TriggerNode } from './TriggerNode';
import { AgentNode } from './AgentNode';
import { TerminalNode } from './TerminalNode';
import { HttpNode } from './HttpNode';
import { FileNode } from './FileNode';
import { ChatNode } from './ChatNode';
import { RouterNode } from './RouterNode';
import { WorktreeNode } from './WorktreeNode';
import { LiveCoderNode } from './LiveCoderNode';
import { EndNode } from './EndNode';

export { TriggerNode, AgentNode, TerminalNode, HttpNode, FileNode, ChatNode, RouterNode, WorktreeNode, LiveCoderNode, EndNode };

export const nodeTypes = {
  trigger: TriggerNode,
  agent: AgentNode,
  terminal: TerminalNode,
  http: HttpNode,
  file: FileNode,
  chat: ChatNode,
  router: RouterNode,
  worktree: WorktreeNode,
  'live-coder': LiveCoderNode,
  end: EndNode,
};
