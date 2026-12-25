"""Repair GitHub App avatars at the native VS Code history provider."""

import json
import re
from pathlib import Path
from platform_paths import app_resources

START = "\n/* sweetiebot-github-history-avatars:start */\n"
END = "\n/* sweetiebot-github-history-avatars:end */\n"
METHOD = re.compile(r"async\s+provideAvatar\s*\(\s*([\w$]+)\s*,\s*([\w$]+)\s*\)\s*\{")
ORIGINAL = "sweetiebotOriginalProvideAvatar"

# Run inside the built-in GitHub extension host, not in the workbench DOM.
# The REST account ID is stable even if the commit uses a custom email alias.
HELPER = r"""
const sweetiebotResolveHistoryAvatars = (() => {
  const cache = new Map();
  const pending = new Map();
  let pausedUntil = 0;
  let active = 0;
  const queue = [];
  const limit = 6;
  function schedule(task) {
    return new Promise(resolve => {
      const run = async () => {
        active++;
        try { resolve(await task()); }
        catch { resolve(undefined); }
        finally {
          active--;
          queue.shift()?.();
        }
      };
      if (active < limit) void run();
      else queue.push(run);
    });
  }
  async function token() {
    try {
      const vscode = await import("vscode");
      const session = await vscode.authentication.getSession(
        "github", ["repo", "workflow", "user:email", "read:user"], { silent: true });
      return session?.accessToken;
    } catch { return undefined; }
  }
  async function lookup(id, credentials) {
    const now = Date.now();
    const saved = cache.get(id);
    if (saved && saved.until > now) return saved.avatar;
    if (pending.has(id)) return pending.get(id);
    if (pausedUntil > now || queue.length >= 64) return undefined;
    const work = schedule(async () => {
      if (pausedUntil > Date.now()) return undefined;
      const headers = { Accept: "application/vnd.github+json" };
      const accessToken = await credentials();
      if (accessToken) headers.Authorization = "Bearer " + accessToken;
      const response = await fetch("https://api.github.com/user/" + id, {
        headers, redirect: "error", signal: AbortSignal.timeout(2500)
      });
      if (response.status === 403 || response.status === 429) {
        const retry = Number(response.headers.get("retry-after")) || 60;
        const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
        pausedUntil = Math.max(Date.now() + retry * 1000, reset || 0);
      }
      if (!response.ok) return undefined;
      const account = await response.json();
      if (String(account.id) !== id) return undefined;
      if (account.type !== "Bot") {
        if (account.type === "User" || account.type === "Organization")
          remember(id, undefined);
        return undefined;
      }
      const avatar = new URL(account.avatar_url);
      if (avatar.origin !== "https://avatars.githubusercontent.com" ||
          avatar.username || avatar.password || !/^\/(?:in|u)\/[0-9]+$/.test(avatar.pathname))
        return undefined;
      remember(id, avatar.href);
      return avatar.href;
    });
    pending.set(id, work);
    try {
      const avatar = await work;
      if (!cache.has(id) || cache.get(id).until <= Date.now()) {
        cache.set(id, { avatar, until: Date.now() + 60000 });
        if (cache.size > 1024) cache.delete(cache.keys().next().value);
      }
      return avatar;
    } finally {
      pending.delete(id);
    }
  }
  function remember(id, avatar) {
    cache.delete(id);
    cache.set(id, { avatar, until: Date.now() + 6 * 60 * 60 * 1000 });
    if (cache.size > 1024) cache.delete(cache.keys().next().value);
  }
  return async (results, query) => {
    if (!(results instanceof Map)) return results;
    const candidates = new Map();
    // Resolve only the native noreply shortcut, not unrelated image URLs.
    for (const commit of query.commits || []) {
      const email = /^([0-9]+)\+([^@]+)@users\.noreply\.github\.com$/i.exec(commit.authorEmail || "");
      if (!email) continue;
      let original;
      try { original = new URL(results.get(commit.hash)); } catch { continue; }
      if (original.origin !== "https://avatars.githubusercontent.com" ||
          original.pathname !== "/u/" + email[1]) continue;
      let group = candidates.get(email[1]);
      if (!group) {
        group = { id: email[1], botHint: false, commits: [] };
        candidates.set(email[1], group);
      }
      group.botHint ||= /\[bot\]$/i.test(email[2]);
      group.commits.push({ hash: commit.hash, original });
    }
    const corrected = new Map(results);
    let session;
    const credentials = () => session ||= token();
    // Prefer explicit bot accounts when a large history contains many IDs.
    const groups = [...candidates.values()].sort((a, b) => Number(b.botHint) - Number(a.botHint));
    const settled = new Map();
    let timer;
    await Promise.race([
      Promise.all(groups.map(async group => {
        const avatar = await lookup(group.id, credentials);
        if (avatar) settled.set(group.id, avatar);
      })),
      new Promise(resolve => { timer = setTimeout(resolve, 3000); })
    ]);
    clearTimeout(timer);
    for (const group of groups) {
      const avatar = settled.get(group.id);
      if (!avatar) continue;
      for (const { hash, original } of group.commits) {
        const url = new URL(avatar);
        if (original.searchParams.has("s"))
          url.searchParams.set("s", original.searchParams.get("s"));
        corrected.set(hash, url.href);
      }
    }
    return corrected;
  };
})();
"""


def transform(source, remove=False):
    if source.count(START) != source.count(END) or source.count(START) > 1:
        raise ValueError("Incomplete GitHub history avatar patch.")
    if START in source:
        before, remainder = source.split(START)
        metadata, after = remainder.split(END)
        line = metadata.split("\n", 1)[0]
        if not line.startswith("/* edit:") or not line.endswith(" */"):
            raise ValueError("Invalid GitHub history avatar patch metadata.")
        original, replacement = json.loads(line[8:-3])
        source = before + after
        if source.count(replacement) != 1:
            raise ValueError("GitHub history avatar patch changed; refusing to overwrite it.")
        source = source.replace(replacement, original, 1)
    if remove:
        return source
    matches = list(METHOD.finditer(source))
    if (len(matches) != 1 or ORIGINAL in source or
            "avatars.githubusercontent.com/u/" not in source or "github.showAvatar" not in source):
        raise ValueError("Unsupported built-in GitHub history provider.")
    match = matches[0]
    original = match.group()
    repo, query = match.groups()
    replacement = (
        f"async provideAvatar({repo},{query}){{"
        f"const sweetiebotNativeAvatars=await this.{ORIGINAL}({repo},{query});"
        f"try{{return await sweetiebotResolveHistoryAvatars(sweetiebotNativeAvatars,{query})}}"
        "catch{return sweetiebotNativeAvatars}}"
        + original.replace("provideAvatar", ORIGINAL, 1)
    )
    metadata = "/* edit:" + json.dumps([original, replacement]) + " */\n"
    return source.replace(original, replacement, 1) + START + metadata + HELPER + END


def patch_files(app, remove=False):
    extension = app_resources(app) / "extensions/github"
    manifest = extension / "package.json"
    if not manifest.is_file():
        return []
    main = json.loads(manifest.read_text(encoding="utf-8")).get("main")
    if not isinstance(main, str):
        return []
    path = extension / main
    if not path.resolve().is_relative_to(extension.resolve()) or not path.is_file():
        return []
    old = path.read_text(encoding="utf-8")
    if remove and START not in old and END not in old:
        return []
    try:
        new = transform(old, remove=remove)
    except ValueError as error:
        if START in old or END in old:
            raise
        print(f"Warning: GitHub history avatar repair skipped: {error}")
        return []
    return [(path, old, new)]
