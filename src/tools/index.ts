import { ToolRegistry } from './registry.js';
import { listTool, readTool, searchTool, writeTool } from './fs.js';
import { shellTool } from './shell.js';
import { gitBranchTool, gitCommitTool, gitDiffTool, gitPushTool, gitStatusTool } from './git.js';
import { githubCommentTool, githubIssueTool, githubPrTool } from './github.js';
import { webFetchTool } from './web.js';

export { exec } from './shell.js';
export { ToolRegistry, argNumber, argString } from './registry.js';

export function createDefaultTools(): ToolRegistry {
  return new ToolRegistry()
    .register(readTool)
    .register(listTool)
    .register(searchTool)
    .register(writeTool)
    .register(shellTool)
    .register(webFetchTool)
    .register(gitStatusTool)
    .register(gitDiffTool)
    .register(gitCommitTool)
    .register(gitBranchTool)
    .register(gitPushTool)
    .register(githubPrTool)
    .register(githubIssueTool)
    .register(githubCommentTool);
}
