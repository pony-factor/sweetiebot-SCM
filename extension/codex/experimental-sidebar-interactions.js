"use strict";

const bounded = (value, max = 2000) => typeof value === "string" ? value.slice(0, max) : "";
const validFieldId = value => typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
const validChoice = value => typeof value === "string" && value.length > 0 && value.length <= 500;

function normalizeUserInputQuestions(params) {
  if (!Array.isArray(params?.questions) || !params.questions.length || params.questions.length > 8) return null;
  const seen = new Set(), questions = [];
  for (const question of params.questions) {
    if (!validFieldId(question?.id) || seen.has(question.id) ||
        typeof question.question !== "string" || !question.question.trim() || question.question.length > 2000) return null;
    seen.add(question.id);
    const rawOptions = question.options == null ? [] : question.options;
    if (!Array.isArray(rawOptions) || rawOptions.length > 30) return null;
    const options = [];
    for (const option of rawOptions) {
      if (!validChoice(option?.label) || typeof option.description !== "string" || option.description.length > 1000) return null;
      options.push({ label: bounded(option.label, 120), description: bounded(option.description, 500) });
    }
    questions.push({
      id: question.id,
      header: bounded(question.header, 120),
      question: bounded(question.question, 2000),
      isOther: question.isOther === true,
      isSecret: question.isSecret === true,
      options
    });
  }
  return questions;
}

function normalizeChoices(schema) {
  let values = [];
  if (Array.isArray(schema?.oneOf)) {
    values = schema.oneOf.map(option => ({ value: option?.const, label: option?.title }));
  } else if (Array.isArray(schema?.enum)) {
    values = schema.enum.map((value, index) => ({ value, label: schema.enumNames?.[index] || value }));
  } else if (Array.isArray(schema?.anyOf)) {
    values = schema.anyOf.map(option => ({ value: option?.const, label: option?.title }));
  }
  if (!values.length || values.length > 30) return null;
  const seen = new Set(), choices = [];
  for (const option of values) {
    if (!validChoice(option.value) || typeof option.label !== "string" || !option.label.trim() || option.label.length > 160 || seen.has(option.value)) return null;
    seen.add(option.value);
    choices.push({ value: option.value, label: bounded(option.label, 120) });
  }
  return choices;
}

function normalizeMcpElicitation(params) {
  if (params?.mode !== "form" || !params.requestedSchema || params.requestedSchema.type !== "object" ||
      !params.requestedSchema.properties || typeof params.requestedSchema.properties !== "object" ||
      Array.isArray(params.requestedSchema.properties)) return null;
  const entries = Object.entries(params.requestedSchema.properties);
  if (!entries.length || entries.length > 12) return null;
  const required = new Set(Array.isArray(params.requestedSchema.required) ? params.requestedSchema.required : []);
  if ([...required].some(name => !validFieldId(name) || !Object.prototype.hasOwnProperty.call(params.requestedSchema.properties, name))) return null;
  const fields = [];
  for (const [name, schema] of entries) {
    if (!validFieldId(name) || !schema || typeof schema !== "object") return null;
    const field = { name, title: bounded(schema.title, 120) || name, description: bounded(schema.description, 500), required: required.has(name) };
    if (schema.type === "string" && (Array.isArray(schema.enum) || Array.isArray(schema.oneOf))) {
      field.type = "enum";
      field.choices = normalizeChoices(schema);
      if (!field.choices || (schema.default !== undefined && !field.choices.some(choice => choice.value === schema.default))) return null;
      field.defaultValue = typeof schema.default === "string" ? schema.default : null;
    } else if (schema.type === "array") {
      field.type = "multiEnum";
      field.choices = normalizeChoices(schema.items);
      if (!field.choices) return null;
      field.minItems = Number.isInteger(schema.minItems) ? Math.max(0, Math.min(30, schema.minItems)) : (field.required ? 1 : 0);
      field.maxItems = Number.isInteger(schema.maxItems) ? Math.max(1, Math.min(30, schema.maxItems)) : field.choices.length;
      if (field.minItems > field.maxItems || field.maxItems > field.choices.length) return null;
      field.defaultValue = Array.isArray(schema.default) && schema.default.every(value => field.choices.some(choice => choice.value === value)) ? schema.default.slice(0, field.maxItems) : [];
    } else if (schema.type === "string") {
      if (schema.format != null && !["email", "uri", "date", "date-time"].includes(schema.format)) return null;
      field.type = "string";
      field.format = schema.format || "";
      field.minLength = Number.isInteger(schema.minLength) ? Math.max(0, Math.min(10000, schema.minLength)) : 0;
      field.maxLength = Number.isInteger(schema.maxLength) ? Math.max(1, Math.min(10000, schema.maxLength)) : 2000;
      if (field.minLength > field.maxLength || (schema.default !== undefined && typeof schema.default !== "string")) return null;
      field.defaultValue = typeof schema.default === "string" ? bounded(schema.default, field.maxLength) : "";
    } else if (schema.type === "number" || schema.type === "integer") {
      field.type = schema.type;
      field.minimum = Number.isFinite(schema.minimum) ? schema.minimum : null;
      field.maximum = Number.isFinite(schema.maximum) ? schema.maximum : null;
      if (field.minimum !== null && field.maximum !== null && field.minimum > field.maximum) return null;
      if (schema.default !== undefined && (!Number.isFinite(schema.default) || (field.type === "integer" && !Number.isInteger(schema.default)))) return null;
      field.defaultValue = Number.isFinite(schema.default) ? schema.default : null;
    } else if (schema.type === "boolean") {
      field.type = "boolean";
      if (schema.default !== undefined && typeof schema.default !== "boolean") return null;
      field.defaultValue = typeof schema.default === "boolean" ? schema.default : null;
    } else return null;
    fields.push(field);
  }
  return {
    serverName: bounded(params.serverName, 120) || "MCP server",
    message: bounded(params.message, 2000),
    fields
  };
}

function projectSubagentResult(thread, parentThreadId, childThreadId, cwd) {
  if (!thread || thread.id !== childThreadId || thread.parentThreadId !== parentThreadId || thread.cwd !== cwd || !Array.isArray(thread.turns)) return null;
  const messages = thread.turns.slice(-20).flatMap(turn =>
    (Array.isArray(turn?.items) ? turn.items : [])
      .filter(item => item?.type === "agentMessage" && typeof item.text === "string" && item.text.trim())
      .map(item => ({ text: bounded(item.text, 20000), final: item.phase === "final_answer" }))
  );
  const selected = messages.filter(item => item.final).at(-1) || messages.at(-1);
  return selected?.text || null;
}

module.exports = { normalizeUserInputQuestions, normalizeMcpElicitation, projectSubagentResult };
