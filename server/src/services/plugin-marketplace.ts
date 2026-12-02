import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { pluginMarketplaces, toolConnections, type Db } from "@paperclipai/db";
import { parseGitHubSkillRepositoryUrl, type MarketplaceInstall, type PluginMarketplace } from "@paperclipai/shared";
import { HttpError, conflict, notFound, unprocessable } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { companySkillService, type MarketplaceSkillAuthorization } from "./company-skills.js";
import { refreshMarketplaceCatalog } from "./plugin-marketplace-catalog.js";
import { withSkillVersionCacheLock } from "./skill-version-cache.js";
import { toolAccessService } from "./tool-access.js";
import type { ActorInfo } from "./tool-access/types.js";

const defaultSources = [
  ["claude-official", "https://github.com/anthropics/claude-plugins-official"],
  ["codex-official", "https://github.com/openai/plugins"],
] as const;

function initialMarketplace(): PluginMarketplace {
  return {
    sources: defaultSources.map(([id, repositoryUrl]) => ({
      id, repositoryUrl, ref: "main", commitSha: null, refreshedAt: null, plugins: [],
    })),
    installs: [],
  };
}

type MarketplaceActor = ActorInfo & { actorType: "user"; actorId: string };

export function pluginMarketplaceService(db: Db) {
  async function read(companyId: string, connection = db): Promise<PluginMarketplace> {
    const [row] = await connection.select({ state: pluginMarketplaces.state }).from(pluginMarketplaces)
      .where(eq(pluginMarketplaces.companyId, companyId));
    return row?.state ?? initialMarketplace();
  }

  async function change<T>(
    companyId: string, actor: MarketplaceActor, action: string,
    operation: (state: PluginMarketplace, tx: Db, events: ActivityPublication[]) => Promise<{ result: T; id: string }>,
  ) {
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async transaction => {
      const tx = transaction as unknown as Db;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`plugin-marketplace:${companyId}`}, 0))`);
      const state = await read(companyId, tx);
      const { result, id } = await operation(state, tx, publications);
      await tx.insert(pluginMarketplaces).values({ companyId, state })
        .onConflictDoUpdate({ target: pluginMarketplaces.companyId, set: { state } });
      await logActivity(tx, {
        companyId, actorType: actor.actorType, actorId: actor.actorId,
        action: `plugin_marketplace.${action}`, entityType: "plugin_marketplace", entityId: id,
      }, publications);
      return result;
    });
    publications.forEach(publishActivity);
    return result;
  }

  function sourceById(state: PluginMarketplace, id: string) {
    const source = state.sources.find(item => item.id === id);
    if (!source) throw notFound("Marketplace source not found.");
    return source;
  }

  return {
    read,
    async add(companyId: string, actor: MarketplaceActor, input: { repositoryUrl: string; ref: string }) {
      const repositoryUrl = parseGitHubSkillRepositoryUrl(input.repositoryUrl)!.repositoryUrl;
      const catalog = await refreshMarketplaceCatalog({ repositoryUrl, ref: input.ref });
      return change(companyId, actor, "source_added", async state => {
        if (state.sources.some(source => source.repositoryUrl === repositoryUrl && source.ref === input.ref)) {
          throw conflict("This marketplace repository and ref already exist.");
        }
        if (state.sources.length >= 20) throw unprocessable("A company can have at most 20 marketplace sources.");
        const source = { id: randomUUID(), ...catalog };
        state.sources.push(source);
        return { result: source, id: source.id };
      });
    },
    async refresh(companyId: string, actor: MarketplaceActor, id: string) {
      const baseline = sourceById(await read(companyId), id);
      const catalog = await refreshMarketplaceCatalog({ repositoryUrl: baseline.repositoryUrl, ref: baseline.ref }, baseline);
      return change(companyId, actor, "source_refreshed", async state => {
        const current = sourceById(state, id);
        if (current.refreshedAt !== baseline.refreshedAt) throw conflict("This marketplace was refreshed in another request.");
        const source = Object.assign(current, catalog);
        return { result: source, id };
      });
    },
    async removeSource(companyId: string, actor: MarketplaceActor, id: string) {
      return change(companyId, actor, "source_removed", async state => {
        sourceById(state, id);
        if (state.installs.some(pack => pack.sourceId === id)) throw conflict("Uninstall this source's packs before removing it.");
        state.sources = state.sources.filter(source => source.id !== id);
        return { result: null, id };
      });
    },
    async install(companyId: string, actor: MarketplaceActor, sourceId: string, name: string, commitSha: string, authorize?: MarketplaceSkillAuthorization) {
      const baseline = await read(companyId);
      const existing = baseline.installs.find(pack => pack.sourceId === sourceId && pack.plugin.name === name);
      if (existing) return existing;
      const plugin = sourceById(baseline, sourceId).plugins.find(item => item.name === name);
      if (!plugin || plugin.unavailable || !plugin.commitSha) throw unprocessable("This plugin is unavailable.");
      if (plugin.commitSha !== commitSha) throw conflict("The plugin revision changed. Review the current preview before installing.");
      const importSkills = await companySkillService(db).prepareMarketplaceSkillImport(
        companyId, plugin.repositoryUrl, commitSha, plugin.directory, plugin.skills, authorize,
      );
      return change(companyId, actor, "installed", async (state, tx, events) => {
        const previous = state.installs.find(pack => pack.sourceId === sourceId && pack.plugin.name === name);
        if (previous) return { result: previous, id: previous.id };
        const current = sourceById(state, sourceId).plugins.find(item => item.name === name);
        if (JSON.stringify(current) !== JSON.stringify(plugin)) throw conflict("The plugin preview changed. Review it before installing.");
        const skills = await importSkills(tx);
        const pack: MarketplaceInstall = {
          id: randomUUID(), sourceId, plugin, connections: [],
          skillKeys: skills.map(skill => skill.key),
          skillIds: skills.map(skill => skill.id),
          ownedSkillIds: skills.filter(skill => skill.owned).map(skill => skill.id),
        };
        for (const server of plugin.mcpServers) {
          let connectionId: string | null = null;
          if (server.url) {
            const suffix = createHash("sha256").update(pack.id).update(server.name).digest("hex").slice(0, 12);
            const connection = await tx.transaction(nested => toolAccessService(nested as unknown as Db).createConnection(companyId, {
              name: server.name,
              applicationName: `${plugin.name.slice(0, 55)} · ${server.name.slice(0, 55)} (${suffix})`,
              transport: "mcp_remote", enabled: false, status: "draft",
              config: { url: server.url },
            }, actor)).catch((error: unknown) => {
              if (error instanceof HttpError && error.status >= 400 && error.status < 500) return null;
              throw error;
            });
            connectionId = connection?.id ?? null;
            if (connectionId) await logActivity(tx, {
              companyId, actorType: actor.actorType, actorId: actor.actorId,
              action: "tool_connection.created", entityType: "tool_connection", entityId: connectionId,
              details: { marketplacePackId: pack.id, status: "draft" },
            }, events);
          }
          pack.connections.push({ name: server.name, id: connectionId });
        }
        state.installs.push(pack);
        return { result: pack, id: pack.id };
      });
    },
    async uninstall(companyId: string, actor: MarketplaceActor, id: string, authorize?: MarketplaceSkillAuthorization) {
      return withSkillVersionCacheLock(db, companyId, () => change(companyId, actor, "uninstalled", async (state, tx, events) => {
        const pack = state.installs.find(item => item.id === id);
        if (!pack) throw notFound("Installed pack not found.");
        const remove: string[] = [];
        for (const skillId of pack.ownedSkillIds) {
          const otherPack = state.installs.find(item => item.id !== id && item.skillIds.includes(skillId));
          if (otherPack) otherPack.ownedSkillIds.push(skillId);
          else remove.push(skillId);
        }
        const skills = companySkillService(tx, { packageDb: db, lockDb: db });
        if (authorize) {
          for (const skillId of remove) {
            const skill = await skills.getById(companyId, skillId);
            if (skill) await authorize(tx, "skills.remove", skill);
          }
        }
        for (const item of pack.connections) {
          if (!item.id) continue;
          const [connection] = await tx.select({ id: toolConnections.id, status: toolConnections.status })
            .from(toolConnections).where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, item.id)));
          if (!connection || connection.status === "archived") continue;
          await toolAccessService(tx).archiveConnection(item.id, companyId, actor);
          await logActivity(tx, {
            companyId, actorType: actor.actorType, actorId: actor.actorId,
            action: "tool_connection.archived", entityType: "tool_connection", entityId: item.id,
            details: { marketplacePackId: pack.id },
          }, events);
        }
        await skills.deleteSkills(companyId, remove);
        state.installs = state.installs.filter(item => item.id !== id);
        return { result: null, id };
      }));
    },
  };
}
