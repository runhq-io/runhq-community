import type { DrizzleDb } from '../db/index.js';
import { ProjectService } from './TankService.js';
import { AgentEntityService } from './AgentEntityService.js';
import { TodoService } from './CanonicalTaskExecutionStateService.js';
import { JobService } from './JobService.js';
import { WorktreeManager } from './WorktreeManager.js';
import { PreviewManager } from './PreviewManager.js';
import { WorkflowService } from '../workflow/service.js';

/**
 * Simple service registry for dependency injection.
 * Lazily instantiates services on first access.
 */
export class ServiceContainer {
  private _projects?: ProjectService;
  private _agentEntities?: AgentEntityService;
  private _todos?: TodoService;
  private _jobs?: JobService;
  private _worktrees?: WorktreeManager;
  private _previews?: PreviewManager;
  private _workflows?: WorkflowService;

  constructor(private db: DrizzleDb) {}

  get projects(): ProjectService {
    return (this._projects ??= new ProjectService(this.db));
  }

  get workflows(): WorkflowService {
    return (this._workflows ??= new WorkflowService(this.db));
  }

  get agentEntities(): AgentEntityService {
    return (this._agentEntities ??= new AgentEntityService(this.db, this.workflows));
  }

  get todos(): TodoService {
    return (this._todos ??= new TodoService(this.db));
  }

  get jobs(): JobService {
    return (this._jobs ??= new JobService(this.db));
  }

  get worktrees(): WorktreeManager {
    return (this._worktrees ??= new WorktreeManager());
  }

  get previews(): PreviewManager {
    return (this._previews ??= new PreviewManager());
  }
}
