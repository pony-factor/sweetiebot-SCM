"""Sensitive Content Protection controls for the local settings page."""

import html
import json

from sensitive_policy import parse_policies


def render_policy_settings(raw):
    try:
        current = parse_policies(raw)
        invalid = ''
        invalid_attribute = ''
    except ValueError:
        current = {}
        invalid = '<p role="alert">The saved policy is invalid. Review the policies before saving.</p>'
        invalid_attribute = ' data-invalid="true"'
    data = html.escape(json.dumps(current), quote=True)
    return (f'<div class="settings-group" id="sensitive-policies" data-policies="{data}"{invalid_attribute}>'
            + _STYLE +
            '<h3>Publication policies</h3>'
            '<p>Set global defaults and override them for a host-qualified organization or repository. '
            'The public policy can only add checks or raise enforcement. It also applies when visibility is unknown.</p>'
            '<p>Use exact public addresses and contributor identities. These allowlists apply to built-in email findings.</p>'
            '<p>Policies can add prohibited extensions and directories or lower the default limits of 12 MiB per file '
            'and 260 bytes per repository-relative path. A complete publication review can offer Publish anyway '
            'when file size is the sole finding and enforcement allows approval.</p>'
            + invalid +
            '<input type="hidden" name="sensitiveContentPolicies">'
            '<div id="sensitive-policy-rows"></div>'
            '<div class="policy-actions">'
            '<button type="button" data-add-scope="organization">Add organization policy</button>'
            '<button type="button" data-add-scope="repository">Add repository policy</button>'
            '</div>'
            '<output role="status" id="sensitive-policy-validation"></output>'
            '</div>' + _SCRIPT)


_STYLE = """
<style>
#sensitive-policies .setting[hidden]{display:none}
#sensitive-policies .setting>strong,#sensitive-policies .model-row>label{flex:1;min-width:0;overflow-wrap:anywhere}
#sensitive-policies .setting>[data-field],#sensitive-policies .setting>.model-picker{width:min(440px,52%);min-width:0;flex:none;margin-left:auto}
#sensitive-policies [data-field]{padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--text);font:inherit}
#sensitive-policies select[data-field]{cursor:pointer}
#sensitive-policies textarea[data-field]{resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
#sensitive-policies .model-picker input{width:100%;padding-right:36px}
#sensitive-policies [data-field]:focus-visible,#sensitive-policies button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
#sensitive-policies .policy-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:12px}
#sensitive-policies .policy-remove{display:block;margin:8px 0 0 auto}
#sensitive-policies :is(.policy-actions button,.policy-remove){background:var(--bg)}
#sensitive-policies :is(.policy-actions button,.policy-remove):hover{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 12%,var(--bg))}
@media(max-width:460px){
  #sensitive-policies .setting{flex-direction:column;align-items:stretch;gap:8px}
  #sensitive-policies .setting>[data-field],#sensitive-policies .setting>.model-picker{width:100%;margin-left:0}
}
</style>
"""


_SCRIPT = """
<script>
(() => {
  const editor = document.getElementById('sensitive-policies');
  const form = editor.closest('form');
  const rows = document.getElementById('sensitive-policy-rows');
  const hidden = editor.querySelector('[name="sensitiveContentPolicies"]');
  const status = document.getElementById('sensitive-policy-validation');
  const initial = JSON.parse(editor.dataset.policies);
  let invalidSaved = editor.dataset.invalid === 'true';
  let modelSequence = 0;
  const detectors = {
    credentials: 'Credential scanning', pii: 'Personal and financial information',
    images: 'Image analysis', documents: 'Document and embedded-image analysis',
    background: 'Advisory scans after local commits'
  };
  const modelKeys = ['textModel', 'visionModel'];
  const listKeys = ['publicEmails', 'contributorIdentities', 'prohibitedExtensions', 'prohibitedDirectories',
    'syntheticFixtureDigests'];
  const fileLimits = {maxFileBytes: ['Maximum file size (bytes)', 12582912],
    maxPathBytes: ['Maximum path length (bytes)', 260]};

  function field(row, key, label, control) {
    const item = document.createElement('label');
    item.className = 'setting';
    const title = document.createElement('strong');
    title.textContent = label;
    item.append(title, control);
    control.name = 'sensitivePolicyDraft';
    control.dataset.field = key;
    row.append(item);
    return control;
  }

  function select(row, key, label, choices, value) {
    const input = document.createElement('select');
    for (const [id, name] of choices) input.add(new Option(name, id));
    input.value = value ?? '';
    return field(row, key, label, input);
  }

  function modelField(row, name, label, endpoint, value) {
    const fieldRow = document.createElement('div');
    fieldRow.className = 'setting model-row';
    const picker = document.createElement('div');
    picker.className = 'model-picker';
    picker.dataset.modelEndpoint = endpoint;
    const input = document.createElement('input');
    input.id = 'sensitive-policy-model-' + (++modelSequence);
    input.type = 'text';
    input.name = 'sensitivePolicyDraft';
    input.dataset.field = name;
    input.value = value || '';
    input.placeholder = 'Installed Ollama model';
    input.autocomplete = 'off';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    const title = document.createElement('label');
    title.htmlFor = input.id;
    title.textContent = label;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'model-picker-toggle';
    toggle.textContent = '▾';
    toggle.setAttribute('aria-label', 'Choose ' + label.toLowerCase());
    toggle.setAttribute('aria-expanded', 'false');
    const options = document.createElement('div');
    options.className = 'model-options';
    options.id = input.id + '-options';
    options.setAttribute('role', 'listbox');
    options.hidden = true;
    input.setAttribute('aria-controls', options.id);
    picker.append(input, toggle, options);
    fieldRow.append(title, picker);
    row.append(fieldRow);
    document.dispatchEvent(new CustomEvent('sweetiebot:model-picker-added', {detail: picker}));
    return fieldRow;
  }

  const enabled = [['', 'Inherit'], ['true', 'On']];
  const modes = [['', 'Inherit'], ['audit', 'Audit findings'], ['review', 'Block with one-time authorization'],
    ['block', 'Block without bypass']];

  function addPolicy(scope, key = '', policy = {}) {
    const row = document.createElement('details');
    row.className = 'settings-group';
    row.dataset.scope = scope;
    row.open = scope === 'global' || !(scope in initial) || !key && scope !== 'public';
    const summary = document.createElement('summary');
    summary.textContent = key || ({global: 'Global', public: 'Public and unknown visibility',
      organization: 'Organization', repository: 'Repository'})[scope];
    row.append(summary);
    if (scope === 'organization' || scope === 'repository') {
      const name = document.createElement('input');
      name.type = 'text';
      name.value = key;
      name.placeholder = scope === 'organization' ? 'github.com/organization' : 'github.com/organization/repository';
      field(row, 'scopeName', 'Git destination', name);
      name.addEventListener('input', () => { summary.textContent = name.value.trim() || 'Git destination'; });
    }
    if (scope === 'repository') {
      select(row, 'visibility', 'Repository visibility', [['', 'Unknown'], ['public', 'Public'],
        ['private', 'Private']], policy.visibility);
    }
    for (const [name, label] of Object.entries(detectors)) {
      const choices = scope === 'public' ? enabled : [...enabled, ['false', 'Off']];
      select(row, name, label, choices, policy[name] === undefined ? '' : String(policy[name]));
    }
    select(row, 'enforcement', 'Publication enforcement', scope === 'public'
      ? modes.filter(([id]) => id !== 'audit') : modes, policy.enforcement);
    for (const [name, [label, maximum]] of Object.entries(fileLimits)) {
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '1';
      input.max = String(maximum);
      input.step = '1';
      input.value = policy[name] ?? '';
      input.placeholder = 'Inherit';
      field(row, name, label, input);
    }
    for (const [index, name] of modelKeys.entries()) {
      const endpoint = index === 0 ? '/sensitive-scan-models' : '/sensitive-scan-vision-models';
      const choices = [['', 'Inherit'], ['model', 'Choose model']];
      if (scope !== 'public') choices.splice(1, 0, ['off', 'Off']);
      const mode = select(row, name + 'Mode', index === 0 ? 'Local text model' : 'Local vision model',
        choices, name in policy ? (policy[name] ? 'model' : 'off') : '');
      const modelRow = modelField(row, name, index === 0 ? 'Text model name' : 'Vision model name',
        endpoint, policy[name]);
      const update = () => { modelRow.hidden = mode.value !== 'model'; };
      update();
      mode.addEventListener('change', update);
    }
    for (const [name, label, placeholder] of [
      ['customPatterns', 'Custom patterns (JSON)', '[{"id":"internal-key","regex":"..."}]'],
      ['publicEmails', 'Public email addresses (one per line)', 'support@your-company.com'],
      ['contributorIdentities', 'Approved contributor identities (one per line)', 'Name <contributor@your-company.com>'],
      ['prohibitedExtensions', 'Additional prohibited extensions (one per line)', '.backup'],
      ['prohibitedDirectories', 'Additional prohibited directories (one per line)', 'private-exports'],
      ...(scope === 'repository' ? [['syntheticFixtureDigests',
        'Approved synthetic fixture SHA-256 digests (one per line)', 'SHA-256 of the reviewed Git blob']] : [])
    ]) {
      const input = document.createElement('textarea');
      input.rows = 2;
      input.placeholder = placeholder;
      input.value = name === 'customPatterns'
        ? (policy[name]?.length ? JSON.stringify(policy[name], null, 2) : '')
        : (policy[name] || []).join('\\n');
      field(row, name, label, input);
      if (name === 'syntheticFixtureDigests') addFixturePicker(row, input);
    }
    if (scope === 'organization' || scope === 'repository') {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'policy-remove';
      remove.textContent = 'Remove policy';
      remove.addEventListener('click', () => { row.remove(); changed(); });
      row.append(remove);
    }
    rows.append(row);
    return row;
  }

  function serialize() {
    const result = Object.create(null);
    for (const row of rows.children) {
      const scope = row.dataset.scope;
      const fields = Object.fromEntries([...row.querySelectorAll('[data-field]')].map(
        input => [input.dataset.field, input.value.trim()]));
      const policy = Object.create(null);
      for (const name of Object.keys(detectors)) {
        if (fields[name]) policy[name] = fields[name] === 'true';
      }
      for (const name of modelKeys) {
        if (fields[name + 'Mode'] === 'off') policy[name] = '';
        if (fields[name + 'Mode'] === 'model') {
          if (!fields[name]) throw new Error('Enter the local model name.');
          policy[name] = fields[name];
        }
      }
      for (const name of ['enforcement', 'visibility']) if (fields[name]) policy[name] = fields[name];
      for (const name of Object.keys(fileLimits)) {
        const input = row.querySelector('[data-field="' + name + '"]');
        if (!input.validity.valid) throw new Error('Enter a whole-number file or path limit within the allowed range.');
        if (fields[name]) policy[name] = Number(fields[name]);
      }
      if (fields.customPatterns) {
        try { policy.customPatterns = JSON.parse(fields.customPatterns); }
        catch { throw new Error('Custom patterns must be a JSON array.'); }
      }
      for (const name of listKeys) {
        if (fields[name]) policy[name] = fields[name].split(/\\r?\\n/).map(line => line.trim()).filter(Boolean);
      }
      if (scope === 'organization' || scope === 'repository') {
        const key = fields.scopeName;
        if (!key) {
          if (Object.keys(policy).length) throw new Error('Enter a host-qualified Git destination.');
          continue;
        }
        const entries = result[scope] ??= Object.create(null);
        if (Object.hasOwn(entries, key)) throw new Error('Each Git destination can have one policy.');
        entries[key] = policy;
      } else if (Object.keys(policy).length) result[scope] = policy;
    }
    return JSON.stringify(result);
  }

  function update(event) {
    if (event) invalidSaved = false;
    if (invalidSaved) {
      hidden.value = 'invalid';
      return;
    }
    try { hidden.value = serialize(); status.textContent = ''; }
    catch (error) { hidden.value = 'invalid'; status.textContent = error.message; }
  }

  function changed() {
    update(true);
    hidden.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function addFixturePicker(row, digests) {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.hidden = true;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Add digest from file';
    const result = document.createElement('output');
    result.setAttribute('role', 'status');
    row.append(picker, button, result);
    button.addEventListener('click', () => picker.click());
    picker.addEventListener('change', async event => {
      event.stopPropagation();
      const file = picker.files[0];
      picker.value = '';
      if (!file) return;
      if (file.size > fileLimits.maxFileBytes[1]) {
        result.textContent = 'Choose a fixture of 12 MiB or less to register its digest.';
        return;
      }
      button.disabled = true;
      try {
        const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
        const entries = digests.value.split(/\\r?\\n/).map(line => line.trim()).filter(Boolean);
        if (entries.includes(digest)) {
          result.textContent = 'This digest is already listed.';
        } else if (entries.length >= 64) {
          result.textContent = 'This repository policy already lists 64 digests.';
        } else {
          digests.value = [...entries, digest].join('\\n');
          changed();
          result.textContent = 'Digest added. Save the policy to approve it.';
        }
      } catch {
        result.textContent = 'The file digest could not be calculated.';
      } finally {
        button.disabled = false;
      }
    });
  }

  addPolicy('global', '', initial.global);
  addPolicy('public', '', initial.public);
  for (const scope of ['organization', 'repository']) {
    for (const [key, policy] of Object.entries(initial[scope] || {})) addPolicy(scope, key, policy);
  }
  editor.addEventListener('input', update);
  editor.addEventListener('change', update);
  for (const button of editor.querySelectorAll('[data-add-scope]')) {
    button.addEventListener('click', () => addPolicy(button.dataset.addScope).querySelector('input').focus());
  }
  form.addEventListener('formdata', event => event.formData.delete('sensitivePolicyDraft'));
  update();
})();
</script>
"""
