"use strict";

function reviewSettings(configuration) {
  const get = (key, fallback) => configuration.get(key, fallback);
  const boolean = key => get(key, false) === true;
  function integer(key, fallback, maximum) {
    const value = get(key, fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
      throw Object.assign(Error("Invalid Codex Pony review budget. Check Magic Settings."),
        { publicReviewMessage: "Invalid Codex Pony review budget. Check Magic Settings." });
    return value;
  }
  const publication = get("ponyReviewPublication", "confirm");
  if (!["confirm", "preview"].includes(publication))
    throw Object.assign(Error("Invalid Codex Pony publication mode."),
      { publicReviewMessage: "Invalid Codex Pony publication mode. Check Magic Settings." });
  return Object.freeze({
    verify: boolean("ponyReviewVerify"), council: boolean("ponyReviewCouncil"),
    remoteChecks: boolean("ponyReviewRemoteChecks"), linkedContext: boolean("ponyReviewLinkedContext"),
    feedback: boolean("ponyReviewFeedback"), publication,
    maxTurns: integer("ponyReviewMaxTurns", 300, 5000),
    deadlineMinutes: integer("ponyReviewDeadlineMinutes", 120, 720)
  });
}

function settingsDescription(settings) {
  const enabled = [settings.verify && "Independent verification", settings.council && "Second GPT reviewer",
    settings.remoteChecks && "GitHub CI metadata", settings.linkedContext && "Linked PR context",
    settings.feedback && "Authorized GitHub feedback"].filter(Boolean);
  return (enabled.length ? enabled.join(" · ") : "Single GPT reviewer") +
    " · " + settings.maxTurns + " turns / " + settings.deadlineMinutes + " min · " +
    (settings.publication === "preview" ? "Preview only" : "Confirm publication");
}

// Limit optional evidence to the exact target repository and the narrow GET
// endpoints used by Harshwhinny. No App write or arbitrary URL can be supplied
// by the evidence adapter. All returned evidence is untrusted model context.
function createEvidenceReader(request, target, head, settings, signal) {
  const root = "repos/" + target.repository + "/";
  return (endpoint, options = {}) => {
    signal.throwIfAborted();
    options.signal?.throwIfAborted();
    if ((options.method || "GET") !== "GET" || typeof endpoint !== "string" || !endpoint.startsWith(root))
      throw Error("Unexpected review evidence request blocked.");
    const route = endpoint.slice(root.length);
    const commit = "commits/" + head;
    const remote = settings.remoteChecks &&
      (route.startsWith(commit + "/") &&
        /^(?:check-runs\?filter=latest&|status\?)per_page=50&page=[12]$/.test(route.slice(commit.length + 1)));
    const linked = settings.linkedContext &&
      (route === "pulls/" + target.number || /^issues\/[1-9]\d*$/.test(route));
    const history = settings.feedback &&
      (/^pulls\/comments\?sort=updated&direction=desc&per_page=50&page=[123]$/.test(route) ||
        /^pulls\/comments\/[1-9]\d*\/reactions\?per_page=50&page=[12]$/.test(route) ||
        /^collaborators\/[A-Za-z0-9-]+\/permission$/.test(route));
    if (!remote && !linked && !history) throw Error("Unexpected review evidence request blocked.");
    return request(endpoint, { method: "GET", signal: options.signal || signal });
  };
}

module.exports = { reviewSettings, settingsDescription, createEvidenceReader };
