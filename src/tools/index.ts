import { ToolRegistry } from './registry.js';
import { editTool, listTool, readTool, searchTool, writeTool } from './fs.js';
import { createShellTool } from './shell.js';
import { createBackgroundTools } from './background.js';
import { gitBranchTool, gitCommitTool, gitDiffTool, gitPushTool, gitStatusTool } from './git.js';
import { githubCommentTool, githubIssueTool, githubPrTool } from './github.js';
import { createWebFetchTool, webFetchTool } from './web.js';
import { createSearchTool, type SearchConfig } from './search.js';
import { createTodoTool } from './todo.js';
import { patchTool } from './patch.js';
import { askUserTool, planEnterTool, planExitTool } from './interactive.js';

export { exec } from './shell.js';
export { ToolRegistry, argNumber, argString } from './registry.js';
export { createSearchTool } from './search.js';
export type { SearchConfig, SearchHit } from './search.js';

export interface DefaultToolOptions {
  /** 搜索配置由 Orchestrator 提供（运行期可换 Key / 换 provider） */
  search?: () => SearchConfig;
  /** 沙箱：shell.run 在这里面跑，带 CPU/内存/时长配额 */
  sandbox?: () => import('../runtime/sandbox.js').Sandbox | undefined;
  /** 外部 MCP server 提供的工具：由 McpRegistry 动态注入 */
  mcp?: () => Array<import('../types.js').Tool>;
  /** 任务待办清单的落盘目录（todo.write 用）；不传就不注册这个工具 */
  todoDir?: string;
  /** 后台任务池（shell.run background + shell.output/list/stop） */
  background?: () => import('../runtime/background.js').BackgroundTasks | undefined;
}

export function createDefaultTools(opts: DefaultToolOptions = {}): ToolRegistry {
  const registry = new ToolRegistry()
    .register(readTool)
    .register(listTool)
    .register(searchTool)
    .register(writeTool)
    .register(editTool)
    .register(patchTool)
    .register(planEnterTool)
    .register(planExitTool)
    .register(askUserTool)
    .register(createShellTool(opts.sandbox, opts.background))
    .register(webFetchTool)
    .register(gitStatusTool)
    .register(gitDiffTool)
    .register(gitCommitTool)
    .register(gitBranchTool)
    .register(gitPushTool)
    .register(githubPrTool)
    .register(githubIssueTool)
    .register(githubCommentTool);

  if (opts.todoDir) registry.register(createTodoTool({ dir: opts.todoDir }));
  if (opts.background) {
    for (const tool of createBackgroundTools(opts.background)) registry.register(tool);
  }

  // MCP 工具是运行期动态出现的（连上才有），所以每次构建都问一次
  for (const tool of opts.mcp?.() ?? []) registry.register(tool);

  if (opts.search) {
    registry.register(createSearchTool(opts.search));
    // 同一份搜索配置也用来决定 web.fetch 走不走 DeepSeek Fetch
    registry.register(createWebFetchTool(opts.search));
  }
  return registry;
}
