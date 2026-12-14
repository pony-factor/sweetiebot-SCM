"use strict";

const bounded = (value, max = 1000) => typeof value === "string" ? value.slice(0, max) : "";

function normalizeMcpServers(result) {
  const data = Array.isArray(result?.data) ? result.data : [];
  return data.slice(0, 100).filter(server => typeof server?.name === "string" && server.name.length <= 128).map(server => {
    const runtime = server.runtimeStatus;
    const runtimeStatus = typeof runtime === "string" ? runtime :
      bounded(runtime?.status || server.status?.status || server.status, 40) || "unknown";
    const failureReason = bounded(server.failureReason || runtime?.failureReason || server.startupStatus?.failureReason, 80);
    const authStatus = bounded(server.authStatus, 40) || "unknown";
    const tools = server.tools && typeof server.tools === "object"
      ? Array.isArray(server.tools) ? server.tools : Object.keys(server.tools)
      : [];
    const toolNames = tools.slice(0, 200).map(tool => typeof tool === "string" ? tool : bounded(tool?.name, 120)).filter(Boolean);
    return {
      name: server.name,
      authStatus,
      runtimeStatus,
      failureReason,
      requiresAuthentication: authStatus === "notLoggedIn" || failureReason === "reauthenticationRequired",
      toolNames,
      toolCount: toolNames.length
    };
  });
}

function normalizeSkills(result, cwd) {
  const groups = Array.isArray(result?.data) ? result.data : [];
  const skills = [];
  for (const group of groups.slice(0, 20)) {
    if (typeof group?.cwd === "string" && group.cwd !== cwd) continue;
    for (const skill of (Array.isArray(group?.skills) ? group.skills : []).slice(0, 200)) {
      const name = bounded(skill?.name, 64);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) continue;
      const path = bounded(skill?.path, 4096);
      skills.push({
        key: String(skills.length),
        name,
        displayName: bounded(skill?.interface?.displayName, 120) || name,
        description: bounded(skill?.interface?.shortDescription || skill?.description, 500),
        enabled: skill?.enabled !== false,
        path: path || null,
        cwd: bounded(group?.cwd, 4096) || cwd
      });
    }
  }
  return skills;
}

function normalizeApps(appsResult, installedResult, detailsResult) {
  const list = Array.isArray(appsResult?.data) ? appsResult.data : [];
  const installed = Array.isArray(installedResult?.apps) ? installedResult.apps : [];
  const details = Array.isArray(detailsResult?.apps) ? detailsResult.apps : [];
  const installedById = new Map(installed.filter(app => typeof app?.id === "string").map(app => [app.id, app]));
  const detailsById = new Map(details.filter(app => typeof app?.id === "string").map(app => [app.id, app]));
  return list.slice(0, 100).filter(app => typeof app?.id === "string" && app.id.length <= 256).map(app => {
    const runtime = installedById.get(app.id);
    const detail = detailsById.get(app.id);
    const tools = Array.isArray(detail?.toolSummaries) ? detail.toolSummaries : [];
    return {
      id: app.id,
      name: bounded(app.name, 160) || app.id,
      description: bounded(app.description, 500),
      accessible: app.isAccessible === true,
      listedEnabled: typeof app.isEnabled === "boolean" ? app.isEnabled : null,
      enabled: typeof runtime?.enabled === "boolean" ? runtime.enabled : (typeof app.isEnabled === "boolean" ? app.isEnabled : null),
      callable: typeof runtime?.callable === "boolean" ? runtime.callable : null,
      pluginDisplayNames: (Array.isArray(detail?.pluginDisplayNames) ? detail.pluginDisplayNames : [])
        .slice(0, 20).map(value => bounded(value, 120)).filter(Boolean),
      tools: tools.slice(0, 100).map(tool => ({
        name: bounded(tool?.name, 160),
        title: bounded(tool?.title, 160),
        description: bounded(tool?.description, 500),
        isEnabled: typeof tool?.isEnabled === "boolean" ? tool.isEnabled : null,
        disabledReason: bounded(tool?.disabledReason, 300),
        isReadOnly: typeof tool?.isReadOnly === "boolean" ? tool.isReadOnly : null
      })).filter(tool => tool.name)
    };
  });
}


function normalizePlugins(listResult, installedResult) {
  const marketplaces = Array.isArray(listResult?.marketplaces) ? listResult.marketplaces : [];
  const installedMarketplaces = Array.isArray(installedResult?.marketplaces) ? installedResult.marketplaces : [];
  const installedById = new Map();
  for (const marketplace of installedMarketplaces.slice(0, 100)) {
    for (const plugin of (Array.isArray(marketplace?.plugins) ? marketplace.plugins : []).slice(0, 500)) {
      const id = bounded(plugin?.id, 256);
      if (id) installedById.set(id, { plugin, marketplaceName: bounded(marketplace?.name, 128) });
    }
  }
  const normalized = new Map();
  const add = (plugin, marketplaceName) => {
    const id = bounded(plugin?.id, 256);
    if (!id) return;
    const installedEntry = installedById.get(id);
    const installedPlugin = installedEntry?.plugin;
    const sourceType = bounded(plugin?.source?.type, 24);
    const info = plugin?.interface || {};
    normalized.set(id, {
      id,
      name: bounded(plugin?.name, 160) || id,
      displayName: bounded(info.displayName, 160) || bounded(plugin?.name, 160) || id,
      description: bounded(info.shortDescription || info.longDescription, 500),
      developerName: bounded(info.developerName, 120),
      category: bounded(info.category, 80),
      marketplaceName: bounded(marketplaceName || installedEntry?.marketplaceName, 128),
      sourceType,
      installed: plugin?.installed === true || Boolean(installedPlugin),
      enabled: typeof installedPlugin?.enabled === "boolean" ? installedPlugin.enabled : plugin?.enabled === true,
      availability: bounded(plugin?.availability, 40),
      disabledReason: bounded(plugin?.disabledReason, 80),
      installPolicy: bounded(plugin?.installPolicy, 80),
      keywords: (Array.isArray(plugin?.keywords) ? plugin.keywords : []).slice(0, 12).map(value => bounded(value, 60)).filter(Boolean)
    });
  };
  for (const marketplace of marketplaces.slice(0, 100)) {
    for (const plugin of (Array.isArray(marketplace?.plugins) ? marketplace.plugins : []).slice(0, 500)) add(plugin, marketplace?.name);
  }
  for (const marketplace of installedMarketplaces.slice(0, 100)) {
    for (const plugin of (Array.isArray(marketplace?.plugins) ? marketplace.plugins : []).slice(0, 500)) {
      const id = bounded(plugin?.id, 256);
      if (id && !normalized.has(id)) add(plugin, marketplace?.name);
    }
  }
  const errorCount = (Array.isArray(listResult?.marketplaceLoadErrors) ? listResult.marketplaceLoadErrors.length : 0) +
    (Array.isArray(installedResult?.marketplaceLoadErrors) ? installedResult.marketplaceLoadErrors.length : 0);
  return { plugins: [...normalized.values()].slice(0, 200), marketplaceErrorCount: errorCount };
}

function normalizeInstructionSources(sources) {
  const values = Array.isArray(sources) ? sources : [];
  return [...new Set(values.filter(value => typeof value === "string" && value.length > 0 && value.length <= 4096))].slice(0, 100);
}

function normalizeIntegrations({ mcpResult, skillsResult, appsResult, installedResult, appDetailsResult, pluginsResult, installedPluginsResult, instructionSources, cwd }) {
  const pluginSnapshot = normalizePlugins(pluginsResult, installedPluginsResult);
  return {
    mcp: normalizeMcpServers(mcpResult),
    skills: normalizeSkills(skillsResult, cwd),
    apps: normalizeApps(appsResult, installedResult, appDetailsResult),
    plugins: pluginSnapshot.plugins,
    pluginMarketplaceErrorCount: pluginSnapshot.marketplaceErrorCount,
    instructionSources: normalizeInstructionSources(instructionSources)
  };
}

function publicIntegrations(snapshot) {
  if (!snapshot) return null;
  return {
    mcp: snapshot.mcp.map(server => ({
      name: server.name, authStatus: server.authStatus, runtimeStatus: server.runtimeStatus,
      failureReason: server.failureReason, requiresAuthentication: server.requiresAuthentication,
      toolNames: server.toolNames, toolCount: server.toolCount
    })),
    skills: snapshot.skills.map(skill => ({
      key: skill.key, name: skill.name, displayName: skill.displayName,
      description: skill.description, enabled: skill.enabled, hasPath: Boolean(skill.path)
    })),
    apps: snapshot.apps.map(app => ({
      id: app.id, name: app.name, description: app.description, accessible: app.accessible,
      listedEnabled: app.listedEnabled, enabled: app.enabled, callable: app.callable,
      pluginDisplayNames: app.pluginDisplayNames, tools: app.tools
    })),
    plugins: snapshot.plugins.map(plugin => ({
      id: plugin.id, name: plugin.name, displayName: plugin.displayName, description: plugin.description,
      developerName: plugin.developerName, category: plugin.category, marketplaceName: plugin.marketplaceName,
      sourceType: plugin.sourceType, installed: plugin.installed, enabled: plugin.enabled,
      availability: plugin.availability, disabledReason: plugin.disabledReason, installPolicy: plugin.installPolicy,
      keywords: plugin.keywords
    })),
    pluginMarketplaceErrorCount: snapshot.pluginMarketplaceErrorCount,
    instructionSources: snapshot.instructionSources
  };
}

function requiresMcpAuthentication(server) {
  return server?.authStatus === "notLoggedIn" || server?.failureReason === "reauthenticationRequired";
}

function safeAuthorizationUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  const candidate = value.trim();
  if (/[\u0000-\u0020\\]/.test(candidate)) return null;
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)(?:[/?#]|$)/i.exec(candidate);
  if (!match) return null;
  const protocol = match[1].toLowerCase() + ":";
  const authority = match[2];
  const hostPort = /^(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::([0-9]{1,5}))?$/i.exec(authority);
  if (!hostPort || hostPort[1].includes("..") || (hostPort[2] && Number(hostPort[2]) > 65535)) return null;
  const hostname = hostPort[1].toLowerCase();
  const localHttp = protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if ((protocol !== "https:" && !localHttp) || !hostname) return null;
  return candidate;
}

function buildTurnInput(text, attachments = [], skill = null) {
  const name = bounded(skill?.name, 64);
  const path = bounded(skill?.path, 4096);
  const validSkill = skill?.enabled !== false && /^[A-Za-z0-9_-]{1,64}$/.test(name) && path;
  const input = [{
    type: "text",
    text: (validSkill ? "$" + name + " " : "") + (typeof text === "string" ? text : ""),
    text_elements: []
  }];
  if (validSkill) input.push({ type: "skill", name, path });
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    if (attachment && ["text", "image", "localImage"].includes(attachment.type)) input.push(attachment);
  }
  return input;
}

module.exports = {
  normalizeMcpServers, normalizeSkills, normalizeApps, normalizePlugins, normalizeInstructionSources,
  normalizeIntegrations, publicIntegrations, requiresMcpAuthentication, safeAuthorizationUrl, buildTurnInput
};
