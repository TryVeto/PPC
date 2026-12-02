import { z } from "zod";
import { parseGitHubSkillRepositoryUrl } from "./github-skill-repository.js";

export const marketplaceSourceInput = z.object({
  repositoryUrl: z.string().trim().max(300).refine(value => {
    const repository = parseGitHubSkillRepositoryUrl(value);
    return repository && !repository.trackingRef;
  }, "Enter a GitHub repository URL"),
  ref: z.string().trim().min(1).max(255).refine(ref =>
    Boolean(parseGitHubSkillRepositoryUrl(`https://github.com/owner/repo/tree/${encodeURIComponent(ref)}`)),
  "Enter a valid branch, tag, or commit"),
});

export interface MarketplacePlugin {
  name: string;
  description: string;
  category: string;
  repositoryUrl: string;
  directory: string;
  commitSha: string | null;
  updatedAt: string | null;
  skills: string[];
  mcpServers: Array<{ name: string; url: string | null }>;
  omitted: string[];
  unavailable: string | null;
}

export interface MarketplaceSource {
  repositoryUrl: string;
  ref: string;
  commitSha: string | null;
  refreshedAt: string | null;
  plugins: MarketplacePlugin[];
}

export interface MarketplaceInstall {
  id: string;
  sourceId: string;
  plugin: MarketplacePlugin;
  skillKeys: string[];
  ownedSkillIds: string[];
  skillIds: string[];
  connections: Array<{ name: string; id: string | null }>;
}

export interface PluginMarketplace {
  sources: Array<MarketplaceSource & { id: string }>;
  installs: MarketplaceInstall[];
}
